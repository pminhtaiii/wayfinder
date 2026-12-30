import json
import logging
from typing import Any, AsyncIterator, Dict, List, Optional, Protocol

import httpx
import jwt
from jwt import (
    InvalidAudienceError,
    InvalidIssuerError,
    InvalidTokenError,
    MissingRequiredClaimError,
)

from agent.auth.claim_token import create_claim_token
from agent.config import get_settings
from agent.observability.chat_observability import safe_opaque_id
from agent.tools.booking_readiness_response import validate_booking_readiness_response
from agent.tools.json_structure import (
    MAX_UPSTREAM_JSON_DEPTH,
    MAX_UPSTREAM_JSON_NODES,
    raw_json_structure_is_within_limits,
)

logger = logging.getLogger(__name__)

MAX_UPSTREAM_BODY_BYTES = 65_536


class UpstreamBodyLimitError(ValueError):
    """Raised when an upstream response cannot be safely loaded into memory."""


class _BoundedResponse(Protocol):
    headers: Any

    def aiter_bytes(self) -> AsyncIterator[bytes]: ...


async def read_bounded_json(
    response: _BoundedResponse,
    max_bytes: int = MAX_UPSTREAM_BODY_BYTES,
    max_depth: int = MAX_UPSTREAM_JSON_DEPTH,
    max_nodes: int = MAX_UPSTREAM_JSON_NODES,
) -> Any:
    """Read decompressed response bytes within a fixed bound before JSON decoding."""
    content_length = response.headers.get("content-length")
    if content_length is not None:
        try:
            declared_size = int(content_length)
        except (TypeError, ValueError):
            declared_size = None
        if declared_size is not None and (declared_size < 0 or declared_size > max_bytes):
            raise UpstreamBodyLimitError("Upstream response body exceeds the permitted size")

    chunks: list[bytes] = []
    total = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > max_bytes:
            raise UpstreamBodyLimitError("Upstream response body exceeds the permitted size")
        chunks.append(chunk)

    body = b"".join(chunks)
    if not raw_json_structure_is_within_limits(body, max_depth=max_depth, max_nodes=max_nodes):
        raise UpstreamBodyLimitError("Upstream response body exceeds structural limits")

    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("Upstream response body is not valid JSON") from exc


class NestJSClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        trace_id: Optional[str] = None,
        correlation_id: Optional[str] = None,
        fencing_token: Optional[Any] = None,
    ):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.headers = {"Authorization": f"Bearer {token}"}
        self.trace_id = safe_opaque_id(trace_id)
        self.correlation_id = safe_opaque_id(correlation_id)
        self.set_fencing_token(fencing_token)

    def set_fencing_token(self, fencing_token: Optional[Any]) -> None:
        self.fencing_token = fencing_token
        if fencing_token is not None:
            self.headers["X-Fencing-Token"] = str(fencing_token)
        else:
            self.headers.pop("X-Fencing-Token", None)

    async def check_user_access(
        self, sub: str, jti: Optional[str] = None, exp: Optional[int] = None
    ) -> Dict[str, Any]:
        """
        Calls service-authenticated NestJS access check POST /api/agent-gateway/chat/access/check.
        """
        settings = get_settings()
        url = f"{self.base_url}/agent-gateway/chat/access/check"
        claim_secret = getattr(settings, "primary_claim_token_secret", settings.CLAIM_TOKEN_SECRET)
        claim_token = create_claim_token(sub, claim_secret)
        headers = {
            "X-Agent-API-Key": settings.AGENT_SERVICE_API_KEY,
            "X-User-Claim": claim_token,
            "Content-Type": "application/json",
        }
        headers["X-Trace-Id"] = self.trace_id
        headers["X-Correlation-Id"] = self.correlation_id
        payload: Dict[str, Any] = {"sub": sub}
        if jti:
            payload["jti"] = jti
        if exp:
            payload["exp"] = exp

        async with httpx.AsyncClient() as client:
            try:
                response = await client.post(url, json=payload, headers=headers)
                if response.status_code == 200:
                    return response.json()
                return {"allowed": False}
            except Exception:
                logger.error("check_user_access_failed")
                return {"allowed": False}

    async def create_session(self, title: Optional[str] = None) -> Dict[str, Any]:
        url = f"{self.base_url}/agent-gateway/chat/sessions"
        payload = {"title": title}
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            return response.json()

    async def create_message(
        self, session_id: str, sender: str, message_type: str, content: str
    ) -> Dict[str, Any]:
        if message_type == "SUMMARY":
            url = f"{self.base_url}/agent-gateway/chat/sessions/{session_id}/summaries"
            payload = {"content": content}
        else:
            url = f"{self.base_url}/agent-gateway/chat/sessions/{session_id}/messages"
            payload = {"sender": sender, "type": message_type, "content": content}
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            return response.json()

    async def create_message_batch(
        self, session_id: str, messages: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        url = f"{self.base_url}/agent-gateway/chat/sessions/{session_id}/turns"
        headers = self._get_gateway_headers()

        payload = {"messages": []}
        for msg in messages:
            payload["messages"].append(
                {
                    "sender": msg.get("sender", "USER"),
                    "type": msg.get("type", "STANDARD"),
                    "content": msg.get("content", ""),
                }
            )

        async with httpx.AsyncClient() as client:
            res = await client.post(url, json=payload, headers=headers)
            res.raise_for_status()
            return res.json()

    async def get_memory(
        self, session_id: str, recent_count: int = 20, unsummarized_only: bool = False
    ) -> Dict[str, Any]:
        url = f"{self.base_url}/agent-gateway/chat/sessions/{session_id}/memory"
        params = {"recentCount": recent_count}
        if unsummarized_only:
            params["unsummarizedOnly"] = "true"
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            response = await client.get(url, params=params, headers=headers)
            response.raise_for_status()
            return response.json()

    def _get_gateway_headers(self) -> dict:
        settings = get_settings()
        try:
            audience = getattr(settings, "JWT_AUDIENCE", "booking-systems-clients")
            issuer = getattr(settings, "JWT_ISSUER", "booking-systems-api")
            secrets = getattr(settings, "jwt_secret_ring", [settings.JWT_SECRET])
            payload = None
            for sec in secrets:
                try:
                    payload = jwt.decode(
                        self.token,
                        sec,
                        algorithms=["HS256"],
                        audience=audience,
                        issuer=issuer,
                        options={"verify_aud": True, "verify_iss": True},
                    )
                    break
                except (InvalidAudienceError, InvalidIssuerError, MissingRequiredClaimError):
                    try:
                        payload = jwt.decode(
                            self.token,
                            sec,
                            algorithms=["HS256"],
                            options={"verify_aud": False, "verify_iss": False},
                        )
                        break
                    except InvalidTokenError:
                        continue
                except InvalidTokenError:
                    continue

            if not payload:
                raise InvalidTokenError("Failed to decode token with any configured secret")

            user_id = payload.get("id") or payload.get("sub")
            if not user_id:
                raise ValueError("Token is missing user identification claims ('id' or 'sub')")
        except InvalidTokenError as exc:
            if isinstance(self.token, str) and not self.token.startswith("ey"):
                user_id = self.token
            else:
                raise ValueError("Invalid authentication token") from exc

        claim_secret = getattr(settings, "primary_claim_token_secret", settings.CLAIM_TOKEN_SECRET)
        claim_token = create_claim_token(str(user_id), claim_secret)
        headers = {"X-Agent-API-Key": settings.AGENT_SERVICE_API_KEY, "X-User-Claim": claim_token}
        if self.correlation_id:
            headers["X-Correlation-ID"] = self.correlation_id
        if self.trace_id:
            headers["X-Trace-ID"] = self.trace_id
        if self.fencing_token is not None:
            headers["X-Fencing-Token"] = str(self.fencing_token)
        return headers

    async def get_gateway_flights_search(
        self, origin: str, destination: str, date: str, passengers: int
    ) -> dict:
        url = f"{self.base_url}/agent-gateway/flights/search"
        params = {
            "origin": origin,
            "destination": destination,
            "date": date,
            "passengers": passengers,
        }
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            async with client.stream("GET", url, params=params, headers=headers) as response:
                if response.status_code == 400:
                    try:
                        data = await read_bounded_json(response)
                        message = data.get("message")
                        if message:
                            return {"error": message}
                    except (UpstreamBodyLimitError, ValueError):
                        logger.warning("flights_search_error_response_unparseable")
                response.raise_for_status()
                return await read_bounded_json(response)

    async def post_gateway_flights_search_v2(
        self,
        chat_session_id: str,
        proposed_snapshot_version: int,
        origin: str,
        destination: str,
        date: str,
        passengers: int,
    ) -> dict:
        url = f"{self.base_url}/agent-gateway/v2/flights/search"
        payload = {
            "chatSessionId": chat_session_id,
            "proposedSnapshotVersion": proposed_snapshot_version,
            "search": {
                "origin": origin,
                "destination": destination,
                "date": date,
                "adults": passengers,
            },
        }
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            async with client.stream("POST", url, json=payload, headers=headers) as response:
                if response.status_code == 400:
                    try:
                        data = await read_bounded_json(response)
                        message = data.get("message")
                        if message:
                            if isinstance(message, list):
                                return {"error": ", ".join(message)}
                            return {"error": str(message)}
                    except (UpstreamBodyLimitError, ValueError):
                        logger.warning("flights_search_v2_error_response_unparseable")
                response.raise_for_status()
                return await read_bounded_json(response, max_depth=7)

    async def search_flights_v2(
        self,
        chat_session_id: str,
        proposed_snapshot_version: int,
        origin: str,
        destination: str,
        date: str,
        passengers: int,
    ) -> dict:
        return await self.post_gateway_flights_search_v2(
            chat_session_id=chat_session_id,
            proposed_snapshot_version=proposed_snapshot_version,
            origin=origin,
            destination=destination,
            date=date,
            passengers=passengers,
        )

    async def get_gateway_user_preferences(self) -> dict:
        url = f"{self.base_url}/agent-gateway/users/preferences"
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            async with client.stream("GET", url, headers=headers) as response:
                response.raise_for_status()
                return await read_bounded_json(response)

    async def get_gateway_user_booking_summaries(self) -> dict:
        url = f"{self.base_url}/agent-gateway/users/bookings/summaries"
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            async with client.stream("GET", url, headers=headers) as response:
                response.raise_for_status()
                return await read_bounded_json(response)

    async def get_gateway_booking_detail(self, booking_reference: str) -> dict:
        if (
            not booking_reference
            or not isinstance(booking_reference, str)
            or not booking_reference.startswith("bkref_")
        ):
            raise ValueError("Invalid booking reference format. Must start with 'bkref_'")
        url = f"{self.base_url}/agent-gateway/users/bookings/{booking_reference}"
        headers = self._get_gateway_headers()
        async with httpx.AsyncClient() as client:
            async with client.stream("GET", url, headers=headers) as response:
                if response.status_code == 404:
                    return {"error": "BOOKING_REFERENCE_NOT_FOUND", "statusCode": 404}
                response.raise_for_status()
                return await read_bounded_json(response)

    async def check_booking_readiness(
        self, flight_offer_id: str, passengers: List[Dict[str, Any]]
    ) -> dict:
        url = f"{self.base_url}/agent-gateway/bookings/readiness"
        headers = self._get_gateway_headers()

        # Validate that no unexpected keys or PII are passed in passengers
        safe_passengers = []
        allowed_keys = {"passengerType", "passengerOrdinal", "sourceType"}

        for p in passengers:
            if not set(p.keys()).issubset(allowed_keys):
                raise ValueError(
                    "Passenger dict contains invalid keys. Only passengerType, passengerOrdinal, and sourceType are allowed."
                )
            safe_passengers.append(
                {
                    "passengerType": p.get("passengerType"),
                    "passengerOrdinal": p.get("passengerOrdinal"),
                    "sourceType": p.get("sourceType"),
                }
            )

        payload = {"flightOfferId": flight_offer_id, "passengers": safe_passengers}

        async with httpx.AsyncClient() as client:
            async with client.stream("POST", url, json=payload, headers=headers) as response:
                if response.status_code != 200 and response.status_code != 201:
                    return {"error": "Booking readiness could not be verified safely."}

                try:
                    body = await read_bounded_json(response)
                except (UpstreamBodyLimitError, ValueError):
                    return {"error": "Received malformed readiness response from server."}
                safe_response = validate_booking_readiness_response(body)
                if safe_response is None:
                    return {"error": "Received malformed readiness response from server."}

                return safe_response

    async def create_handoff_token(
        self,
        attestation: str,
        selected_offer_index: int,
        trace_id: Optional[str] = None,
        correlation_id: Optional[str] = None,
        fingerprint: Optional[str] = None,
    ) -> dict:
        url = f"{self.base_url}/chat-handoff"
        headers = self._get_gateway_headers()
        if trace_id is not None:
            headers["X-Trace-ID"] = safe_opaque_id(trace_id)
        if correlation_id is not None:
            headers["X-Correlation-ID"] = safe_opaque_id(correlation_id)

        payload: dict[str, Any] = {
            "selectionAttestationHash": attestation,
            "selectedOfferIndex": selected_offer_index,
        }

        async with httpx.AsyncClient() as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            body = response.json()
            return {
                "handoffToken": body.get("token") or body.get("handoffToken"),
                "expiresAt": body.get("expiresAt"),
                "display": body.get("display"),
            }

    async def create_handoff(
        self,
        attestation: str,
        offer_index: int,
        fingerprint: Optional[str] = None,
        trace_id: Optional[str] = None,
        correlation_id: Optional[str] = None,
        **kwargs: Any,
    ) -> dict:
        return await self.create_handoff_token(
            attestation=attestation,
            selected_offer_index=offer_index,
            trace_id=trace_id,
            correlation_id=correlation_id,
            fingerprint=fingerprint,
        )

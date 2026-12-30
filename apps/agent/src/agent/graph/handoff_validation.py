"""Resolve the trusted search snapshot and validate the requested checkout offer."""

import logging
from datetime import datetime, timezone

from langchain_core.runnables import RunnableConfig

from agent.graph.state import AgentState
from agent.trusted_search_snapshot import TrustedSearchSnapshotLifecycle

logger = logging.getLogger("agent.graph.nodes")


async def validate_handoff(state: AgentState, config: RunnableConfig) -> dict:
    """Validate snapshot and signal before creating handoff."""
    norm_state = TrustedSearchSnapshotLifecycle.normalize_graph_state(dict(state) if state else {})
    signal = norm_state.get("signal")
    if not signal or not isinstance(signal, dict):
        logger.info("validate_handoff_missing_signal")
        return {"action": {"error": "Missing checkout signal."}}

    offer_index = (
        signal.get("offer_index")
        if signal.get("offer_index") is not None
        else signal.get("selected_index")
    )
    if (
        offer_index is None
        or isinstance(offer_index, bool)
        or not isinstance(offer_index, int)
        or offer_index < 1
    ):
        logger.info("validate_handoff_invalid_offer_index")
        return {"action": {"error": "Missing checkout signal."}}

    configurable = config.get("configurable", {}) if isinstance(config, dict) else {}
    repository = (
        configurable.get("trusted_snapshot_repository") if isinstance(configurable, dict) else None
    )
    has_config_snapshot = isinstance(configurable, dict) and "trusted_snapshot" in configurable
    snapshot = norm_state.get("trusted_snapshot")
    if repository is not None:
        user_id = configurable.get("user_id")
        session_id = configurable.get("thread_id")
        get_snapshot = getattr(repository, "get_snapshot", None)
        if (
            not isinstance(user_id, str)
            or not user_id
            or not isinstance(session_id, str)
            or not session_id
            or not callable(get_snapshot)
        ):
            logger.info("validate_handoff_missing_snapshot_owner")
            return {"action": {"error": "Missing or invalid trusted snapshot."}}
        try:
            active_snapshot = await get_snapshot(user_id, session_id)
        except Exception:
            logger.warning("validate_handoff_snapshot_read_failed")
            active_snapshot = None
        if active_snapshot is None:
            logger.info("validate_handoff_snapshot_owner_mismatch")
            return {"action": {"error": "Missing or invalid trusted snapshot."}}
        snapshot = active_snapshot
    elif has_config_snapshot:
        snapshot = configurable.get("trusted_snapshot")
        if snapshot is None:
            logger.info("validate_handoff_missing_loaded_snapshot")
            return {"action": {"error": "Missing or invalid trusted snapshot."}}
    if hasattr(snapshot, "model_dump"):
        snapshot = snapshot.model_dump(mode="json")

    if not snapshot or not isinstance(snapshot, dict):
        logger.info("validate_handoff_missing_snapshot")
        return {"action": {"error": "Missing or invalid trusted snapshot."}}

    if repository is not None or has_config_snapshot:
        expected_user = configurable.get("user_id")
        expected_session = configurable.get("thread_id")
        if (
            isinstance(expected_user, str)
            and isinstance(expected_session, str)
            and (
                snapshot.get("userId") != expected_user
                or snapshot.get("sessionId") != expected_session
            )
        ):
            logger.info("validate_handoff_snapshot_owner_mismatch")
            return {"action": {"error": "Missing or invalid trusted snapshot."}}

    version = (
        snapshot.get("snapshotVersion")
        if snapshot.get("snapshotVersion") is not None
        else snapshot.get("version")
    )
    if version is None or isinstance(version, bool) or not isinstance(version, int) or version < 1:
        logger.info("validate_handoff_invalid_snapshot_version")
        return {"action": {"error": "Missing or invalid trusted snapshot."}}

    attestation = snapshot.get("selectionAttestation") or snapshot.get("attestation")
    if not attestation or not isinstance(attestation, str) or not attestation.strip():
        logger.info("validate_handoff_invalid_snapshot_attestation")
        return {"action": {"error": "Missing or invalid trusted snapshot."}}

    results = (
        snapshot.get("results") if snapshot.get("results") is not None else snapshot.get("offers")
    )
    if not isinstance(results, list) or len(results) == 0:
        logger.info("validate_handoff_missing_results")
        return {"action": {"error": "Missing or invalid search results in snapshot."}}

    if not (1 <= offer_index <= len(results)):
        logger.info("validate_handoff_offer_index_out_of_bounds")
        return {"action": {"error": "Selected offer index is out of bounds."}}

    expires_at_raw = snapshot.get("expiresAt") or snapshot.get("snapshotExpiresAt")
    if expires_at_raw:
        try:
            if isinstance(expires_at_raw, datetime):
                expires_dt = expires_at_raw
            elif isinstance(expires_at_raw, str):
                expires_dt = datetime.fromisoformat(expires_at_raw.replace("Z", "+00:00"))
            else:
                expires_dt = None

            if expires_dt:
                if expires_dt.tzinfo is None:
                    expires_dt = expires_dt.replace(tzinfo=timezone.utc)
                if expires_dt <= datetime.now(timezone.utc):
                    logger.info("validate_handoff_snapshot_expired")
                    return {
                        "action": {"error": "Search snapshot has expired. Please search again."}
                    }
        except (ValueError, TypeError):
            logger.info("validate_handoff_snapshot_expiry_parse_error")
            return {"action": {"error": "Search snapshot has expired. Please search again."}}

    return {"trusted_snapshot": snapshot} if repository is not None or has_config_snapshot else {}

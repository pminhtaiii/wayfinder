"""Validate the booking readiness response before exposing it to an agent."""

from typing import Optional

_READINESS_SCOPES = {"DOMESTIC", "INTERNATIONAL", "UNKNOWN"}
_READINESS_ACTIONS = {"COMPLETE_PROFILE", "CONTINUE_CHECKOUT"}
_PASSENGER_TYPES = {"ADULT", "CHILD", "INFANT"}
_READINESS_SECTION_NAMES = {
    "itinerary",
    "identity",
    "contact",
    "travel_document",
    "entry_eligibility",
}
_READINESS_FIELD_NAMES = {
    "scope",
    "destinationEntryEligibility",
    "givenName",
    "middleName",
    "familyName",
    "dateOfBirth",
    "gender",
    "title",
    "nationality",
    "email",
    "phoneCountryCode",
    "phoneNumber",
    "documentType",
    "passportNumber",
    "passportExpiry",
    "issuingCountry",
}
_READINESS_STATUSES = {"filled", "missing", "invalid", "warning", "unknown"}
_READINESS_REASONS = {
    "REQUIRED",
    "PASSPORT_VALIDITY_REQUIRES_VERIFICATION",
    "UNSUPPORTED_DOCUMENT_TYPE",
    "EXPIRED",
    "AIRPORT_COUNTRY_UNAVAILABLE",
    "PROFILE_CHANGED",
    "READINESS_DEPENDENCY_UNAVAILABLE",
    "ENTRY_ELIGIBILITY_UNKNOWN",
    "INVALID_COUNTRY",
    "INVALID_DATE",
    "INVALID_DOCUMENT_NUMBER",
    "INVALID_EMAIL",
    "INVALID_GENDER",
    "INVALID_PHONE",
    "INVALID_TITLE",
    "ITINERARY_UNAVAILABLE",
    "TRIP_COMPLETION_UNAVAILABLE",
}


def _has_exact_keys(value: object, expected: set[str]) -> bool:
    return isinstance(value, dict) and set(value.keys()) == expected


def _is_positive_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def validate_booking_readiness_response(data: object) -> Optional[dict]:
    """Return a copied, PII-safe readiness result or ``None`` for malformed data."""
    if not _has_exact_keys(data, {"scope", "ready", "passengers", "nextAction"}):
        return None

    if (
        data["scope"] not in _READINESS_SCOPES
        or not isinstance(data["ready"], bool)
        or data["nextAction"] not in _READINESS_ACTIONS
        or not isinstance(data["passengers"], list)
    ):
        return None

    safe_passengers = []
    for passenger in data["passengers"]:
        if not isinstance(passenger, dict):
            return None
        p_keys = set(passenger.keys())
        has_issues = "issues" in p_keys
        has_sections = "sections" in p_keys
        if not (has_issues or has_sections):
            return None
        expected_keys = {"passengerType", "passengerOrdinal"}
        if has_issues:
            expected_keys.add("issues")
        if has_sections:
            expected_keys.add("sections")
        if p_keys != expected_keys:
            return None

        if passenger["passengerType"] not in _PASSENGER_TYPES or not _is_positive_int(
            passenger["passengerOrdinal"]
        ):
            return None

        safe_issues: list[dict] = []
        safe_sections: list[dict] = []

        if has_issues:
            if not isinstance(passenger["issues"], list):
                return None
            for issue in passenger["issues"]:
                if not _has_exact_keys(issue, {"section", "name", "status", "reason"}):
                    return None
                if (
                    issue["section"] not in _READINESS_SECTION_NAMES
                    or issue["name"] not in _READINESS_FIELD_NAMES
                    or issue["status"] not in _READINESS_STATUSES
                    or (issue["reason"] is not None and issue["reason"] not in _READINESS_REASONS)
                ):
                    return None
                safe_issues.append(
                    {
                        "section": issue["section"],
                        "name": issue["name"],
                        "status": issue["status"],
                        "reason": issue["reason"],
                    }
                )
            sections_map: dict[str, list[dict]] = {}
            for issue in safe_issues:
                sec_name = issue["section"]
                if sec_name not in sections_map:
                    sections_map[sec_name] = []
                sections_map[sec_name].append(
                    {
                        "name": issue["name"],
                        "status": issue["status"],
                        "reason": issue["reason"],
                    }
                )
            safe_sections = [
                {"name": sec_name, "fields": fields} for sec_name, fields in sections_map.items()
            ]
        elif has_sections:
            if not isinstance(passenger["sections"], list):
                return None
            for section in passenger["sections"]:
                if not _has_exact_keys(section, {"name", "fields"}):
                    return None
                if section["name"] not in _READINESS_SECTION_NAMES or not isinstance(
                    section["fields"], list
                ):
                    return None

                safe_fields = []
                for field in section["fields"]:
                    if not _has_exact_keys(field, {"name", "status", "reason"}):
                        return None
                    if (
                        field["name"] not in _READINESS_FIELD_NAMES
                        or field["status"] not in _READINESS_STATUSES
                        or (
                            field["reason"] is not None
                            and field["reason"] not in _READINESS_REASONS
                        )
                    ):
                        return None
                    safe_fields.append(
                        {
                            "name": field["name"],
                            "status": field["status"],
                            "reason": field["reason"],
                        }
                    )
                    safe_issues.append(
                        {
                            "section": section["name"],
                            "name": field["name"],
                            "status": field["status"],
                            "reason": field["reason"],
                        }
                    )

                safe_sections.append({"name": section["name"], "fields": safe_fields})

        safe_passengers.append(
            {
                "passengerType": passenger["passengerType"],
                "passengerOrdinal": passenger["passengerOrdinal"],
                "issues": safe_issues,
                "sections": safe_sections,
            }
        )

    return {
        "scope": data["scope"],
        "ready": data["ready"],
        "passengers": safe_passengers,
        "nextAction": data["nextAction"],
    }

"""``POST /v1/crew/owner/approvals/{approval_id}/decision``."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from e2e.crew_api_contract_spec import APP, OWNER, Case


def _pending(gateway: Any) -> dict[str, str]:
    return {"approval_id": gateway.pending_approval()}


def _is(state: str) -> Callable[[Any], None]:
    def check(body: Any) -> None:
        assert body["state"] == state, body

    return check


CASES = [
    Case(
        "the owner allows a tool call",
        OWNER,
        200,
        json={"decision": "allow"},
        path=_pending,
        check=_is("allowed"),
    ),
    Case(
        "the owner denies a tool call",
        OWNER,
        200,
        json={"decision": "deny"},
        path=_pending,
        check=_is("denied"),
    ),
    Case(
        "a decision the API does not know is refused",
        OWNER,
        400,
        "invalid_request",
        json={"decision": "maybe"},
        path=_pending,
    ),
    Case(
        "an approval nobody asked for is not found",
        OWNER,
        404,
        "not_found",
        json={"decision": "deny"},
        path={"approval_id": "apr_" + "0" * 32},
    ),
    Case(
        "an approval already answered is a conflict",
        OWNER,
        409,
        "approval_already_resolved",
        json={"decision": "allow"},
        path=lambda gateway: {"approval_id": gateway.answered_approval()},
    ),
    Case(
        "an app is refused on an Owner route",
        APP,
        403,
        "owner_only",
        json={"decision": "deny"},
    ),
]

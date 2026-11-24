"""``GET /v1/crew/owner/approvals/{approval_id}``."""

from __future__ import annotations

from e2e.crew_api_contract_spec import APP, OWNER, Case

CASES = [
    Case(
        "the owner reads one approval",
        OWNER,
        200,
        path=lambda gateway: {"approval_id": gateway.pending_approval()},
    ),
    Case(
        "an approval nobody asked for is not found",
        OWNER,
        404,
        "not_found",
        path={"approval_id": "apr_" + "0" * 32},
    ),
    Case("an app is refused on an Owner route", APP, 403, "owner_only"),
]

"""``GET /v1/crew/owner/approvals``.

The engine is the fake ACP backend: a turn of the owner's asks for a tool the gateway
gates, and the approval that turn waits on is the one these cases read.
"""

from __future__ import annotations

from typing import Any

from e2e.crew_api_contract_spec import APP, OWNER, Case


def _lists_an_approval(body: Any) -> None:
    # A row must be there for the schema check to have held one.
    assert body["data"], body


CASES = [
    Case(
        "the owner lists the approvals that wait",
        OWNER,
        200,
        before=lambda gateway: gateway.pending_approval(),
        check=_lists_an_approval,
    ),
    Case("an app is refused on an Owner route", APP, 403, "owner_only"),
]

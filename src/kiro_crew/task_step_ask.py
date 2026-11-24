"""Whether a Task Runner step's final output says it is waiting on someone.

A step's turn ending normally says only that the agent stopped talking. A step
that ends with an ``[OPTIONS: ...]`` trailer, or whose last paragraph says it is
blocked, incomplete or stopping, has not done its work: no user reads the turn
live, so the question would go unanswered and the step would pass. The executor
reads the result here (``task_executor.execute_single_task``) and pauses the run
instead, with the question as the run's error.

Only the last paragraph is read for the declared phrases, so a step that reports
on something else being blocked earlier in its answer still passes.
"""

from __future__ import annotations

import re

from kiro_crew.messaging.renderer import split_options_trailer

_ASK_MAX = 300
# Each phrase is an affirmative, present-tense statement about this step: the
# step itself is incomplete or blocked, or the agent says it is stopping or
# cannot go on.
_DECLARED_STOP_RE = re.compile(
    r"\b(?:this |the )?(?:step|task)(?: \d+)? (?:is|remains) (?:still )?"
    r"(?:incomplete|blocked)\b"
    r"|\bI(?:'m|’m| am) stopping(?: here\b|$)"
    r"|\bI (?:can't|can’t|cannot) (?:finish|complete|proceed|continue)\b",
    re.IGNORECASE,
)
# A clause carrying one of these is a condition or a report of something
# resolved, not a declaration that the step is stuck now.
_QUALIFIER_RE = re.compile(
    r"\b(?:if|unless|when|whenever|once|otherwise|but|however|"
    r"fixed|resolved|completed|succeeded|passed)\b",
    re.IGNORECASE,
)


def _last_paragraph(text: str) -> str:
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    return paragraphs[-1] if paragraphs else ""


def _declares_stop(paragraph: str) -> bool:
    for clause in re.split(r"[.;!?]+", paragraph):
        clause = clause.strip()
        if _DECLARED_STOP_RE.search(clause) and not _QUALIFIER_RE.search(clause):
            return True
    return False


def step_ask(result: str) -> str:
    """The question *result* leaves for the user, or ``""`` when it asks none."""
    body, choices = split_options_trailer(result or "")
    last = " ".join(_last_paragraph(body).split())
    if choices:
        ask = f"{last} [{' | '.join(choices)}]" if last else " | ".join(choices)
    elif _declares_stop(last):
        ask = last
    else:
        return ""
    return ask[:_ASK_MAX]

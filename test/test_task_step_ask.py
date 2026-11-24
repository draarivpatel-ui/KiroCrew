"""A step whose output says it is waiting on someone pauses its run, never passes.

``task_step_ask.step_ask`` reads a step's final result for an ``[OPTIONS:]``
trailer or a last paragraph that declares the step blocked, incomplete or
stopping; ``execute_single_task`` then pauses the run with the question instead
of reviewing and passing the step, and ``_try_replan`` plans nothing around it.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from taskrunner_helpers import _make_mock_sessions

from kiro_crew.task_step_ask import step_ask
from kiro_crew.taskrunner import Step, StepStatus, TaskRun, TaskRunner

_BLOCKED = (
    "I can't finish this step because production access is missing. "
    "I'm stopping here.\n"
    "[OPTIONS: Access granted, continue | Skip this step]"
)


def _runner(tmp_path: Path) -> TaskRunner:
    return TaskRunner(sessions=_make_mock_sessions(), auto_test=False, work_dir=tmp_path)


class TestStepAsk:
    def test_options_trailer_is_a_question(self) -> None:
        ask = step_ask(_BLOCKED)
        assert "production access is missing" in ask
        assert "Access granted, continue | Skip this step" in ask

    def test_bare_options_trailer_names_its_choices(self) -> None:
        assert step_ask("[OPTIONS: Yes | No]") == "Yes | No"

    @pytest.mark.parametrize(
        "text",
        [
            "Checked the config.\n\nStep 3 is incomplete: the AWS access is missing.",
            "Read the logs.\n\nI'm stopping here until the request is approved.",
            "I cannot proceed without the credentials.",
            "This step remains blocked on the approval.",
            "Task 4 is still incomplete.",
            "I can't continue without the token, so I'm stopping here.",
        ],
    )
    def test_declared_stop_in_the_last_paragraph_is_a_question(self, text: str) -> None:
        assert step_ask(text)

    @pytest.mark.parametrize(
        "text",
        [
            "",
            "Done. Created handler.py and routes.py.",
            "The old job was blocked on a lock, so I removed the lock.\n\nAll tests pass.",
            "The old job was blocked on a lock, so I removed the lock. All tests pass.",
            "It is incomplete only if verification fails; verification passed.",
            "The step is incomplete only if the check fails; the check passed.",
            "I'm stopping the dev server now that the tests pass.",
            "I couldn't finish initially, but I fixed the permissions and completed the step. "
            "All tests pass.",
            "If verification fails, this step is blocked; verification passed.",
            "I can't proceed with the old API, but the new one worked and the step is done.",
            "See the [OPTIONS section of the guide.",
        ],
    )
    def test_a_finished_step_asks_nothing(self, text: str) -> None:
        assert step_ask(text) == ""

    def test_the_question_is_bounded(self) -> None:
        assert len(step_ask("I'm stopping here. " + "x" * 1000)) == 300


class TestRunPausesOnAQuestion:
    @pytest.mark.asyncio
    async def test_a_blocked_step_pauses_the_run_unreviewed(self, tmp_path: Path) -> None:
        runner = _runner(tmp_path)
        run = TaskRun(spec_path=str(tmp_path / "t.md"), spec_content="s", status="running")
        step = Step(index=1, title="Read prod", description="d")
        run.tasks = [step, Step(index=2, title="Use it", description="d", depends_on=[1])]

        async def _blocked(_run, task, *args, **kwargs) -> bool:
            task.result = _BLOCKED
            return True

        review = AsyncMock(return_value=True)
        with (
            patch("kiro_crew.task_executor.execute_task", side_effect=_blocked),
            patch("kiro_crew.task_executor.self_review", review),
        ):
            success = await runner._execute_single_task(run, step, "key")

        assert success is False
        assert step.status == StepStatus.PENDING
        assert step.error.startswith("Waiting on input: ")
        assert run.status == "paused"
        assert "production access is missing" in run.error
        assert review.await_count == 0
        assert await runner._try_replan(run, step) is False
        assert run.status == "paused"
        assert run.replan_count == 0

    @pytest.mark.asyncio
    async def test_a_finished_step_still_passes(self, tmp_path: Path) -> None:
        runner = _runner(tmp_path)
        run = TaskRun(spec_path=str(tmp_path / "t.md"), spec_content="s", status="running")
        step = Step(index=1, title="Print", description="d")
        run.tasks = [step]

        async def _done(_run, task, *args, **kwargs) -> bool:
            task.result = "DONE"
            return True

        with (
            patch("kiro_crew.task_executor.execute_task", side_effect=_done),
            patch("kiro_crew.task_executor.self_review", AsyncMock(return_value=True)),
        ):
            success = await runner._execute_single_task(run, step, "key")

        assert success is True
        assert step.status == StepStatus.PASSED
        assert run.status == "running"

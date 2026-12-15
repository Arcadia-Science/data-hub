"""Shared fixtures for the Lambda unit tests."""

from __future__ import annotations
from collections.abc import Iterator
from pathlib import Path

import pytest

from data_hub_lambda.config import lambda_config
from data_hub_lambda.deadline import clear_deadline
from data_hub_shared.config import config


def _reset() -> None:
    clear_deadline()
    config.__init__()
    lambda_config.__init__()


@pytest.fixture(autouse=True)
def _reset_processing_state(tmp_path: Path) -> Iterator[None]:
    """The deadline and both configs are module globals, so one test can leak into the next.

    Each test also gets its own ``LOCAL_DATA_DIRPATH``. Without one, every test downloads to
    ``/tmp/data``, and ``lambda_handler`` deletes that whole folder before and after each file.
    Tests that run at the same time (pytest-xdist workers) would delete each other's files.
    """
    with pytest.MonkeyPatch.context() as env:
        env.setenv("LOCAL_DATA_DIRPATH", str(tmp_path / "local-data"))
        _reset()
        yield
    # The environment is back to what it was, so the configs read that again.
    _reset()

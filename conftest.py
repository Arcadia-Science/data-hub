"""Root pytest hooks: keep the integration tests out of parallel runs.

``make py-test-unit`` runs the unit tests in parallel with pytest-xdist (``-n auto``). The
``@pytest.mark.integration`` tests can't run that way. They all use one Postgres database,
and the suites truncate its tables between tests, so two workers would wipe each other's
rows. Each worker would also run ``next build`` into the same ``web/.next``.
``make py-test-integration`` runs them in one process.
"""

from __future__ import annotations

import pytest


# `trylast`, so that `-m`, `-k` and `--deselect` have already dropped the tests they leave out.
@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Stop a run with ``-n`` that has integration tests selected."""
    # Only a pytest-xdist worker has `workerinput`. A run without `-n` never gets past here.
    if not hasattr(config, "workerinput"):
        return
    if any(item.get_closest_marker("integration") for item in items):
        raise pytest.UsageError(
            "Integration tests can't run with -n, because they share one database and one web "
            "build. Run them in one process with `make py-test-integration`, or leave them out "
            "with -m 'not integration'."
        )

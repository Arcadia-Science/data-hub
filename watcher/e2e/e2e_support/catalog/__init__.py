"""The transition catalog: every state change of the watcher the end-to-end suite must show.

The watcher and the server endpoints it calls are made of small state machines: a file goes
from new to pending to stable, a run is reported, an upload is queued, requested, uploaded
or cancelled, a watcher goes from registered to watching to stale. The catalog lists each
transition once, with a stable ID such as ``file.pending->stable``, in one module per
machine. A test claims what it shows with ``@pytest.mark.covers("file.pending->stable")``.

``watcher/tests/test_e2e_catalog.py`` runs in the normal unit-test run (no server) and fails
when:

* a test names an ID that is not in the catalog,
* a transition that is not ``excluded`` has no test,
* an ``xfail_bug`` transition has no strict xfail test, or a ``covered`` one has only xfail
  tests,
* an ``excluded`` transition has a test,
* a test runs under a kind of driver (``cli`` or ``service``, from its
  ``@pytest.mark.platforms(...)``) where a transition it covers doesn't exist,
* a known-bug test doesn't follow the pattern (see :mod:`e2e_support.catalog.check`), or a
  test uses a way of hiding coverage: ``pytest.skip``, ``skip``/``skipif`` marks,
  ``pytest.param(..., marks=...)``, a conditional ``xfail`` or a mark it can't read.

So adding behavior to the catalog without a test, or deleting a test, fails the PR.

One module per machine, so scenario authors don't edit the same file:

=====================  ========================  ====================================
module                 test file                 covers
=====================  ========================  ====================================
``setup_startup``      ``test_setup_startup``    ``init``, start-up checks, waiting
``detection``          ``test_detection``        files, runs, the initial scan
``upload_auto``        ``test_upload_auto``      uploads in auto mode, crash retry
``upload_queue``       ``test_upload_queue``     manual mode, request-upload, reverts
``heartbeat_status``   ``test_heartbeat_status`` heartbeats and the status shown
``events``             ``test_events``           the reporter and every event kind
``registration_tokens`` ``test_registration_tokens`` registration, tokens, deregistration
``config_sync``        ``test_config_sync``      revisions, ``config edit``, rebuilds
``settings_migration`` ``test_settings_migration`` moving settings out of config.yaml
``local_deletion``     ``test_local_deletion``   deleting uploaded files from the PC
``shutdown``           ``test_shutdown``         graceful stops, kill, ordering
``self_update``        ``test_self_update``      updating from a package index
``windows_service``    ``test_windows_service``  the Windows service
=====================  ========================  ====================================

A test may name transitions from any module: the scenario that makes an event happen also
names its ``event.*`` ID. An owner may change a status in its own module when the work
shows the first guess was wrong (for example moving a transition to ``excluded``), with a
reason.
"""

from __future__ import annotations

from e2e_support.catalog import (
    config_sync,
    detection,
    events,
    heartbeat_status,
    local_deletion,
    registration_tokens,
    self_update,
    settings_migration,
    setup_startup,
    shutdown,
    upload_auto,
    upload_queue,
    windows_service,
)
from e2e_support.catalog.model import (
    BOTH,
    CLI,
    DRIVER_KINDS,
    SERVICE,
    DriverKind,
    Status,
    Transition,
    covered,
    excluded,
    xfail_bug,
)

__all__ = [
    "ALL_TRANSITIONS",
    "BOTH",
    "BY_ID",
    "CLI",
    "DRIVER_KINDS",
    "MACHINES",
    "SERVICE",
    "SERVICE_SUITE_READY",
    "SERVICE_TEST_FILE",
    "DriverKind",
    "Status",
    "Transition",
    "covered",
    "excluded",
    "get",
    "transitions_for",
    "xfail_bug",
]

# The transitions that exist only under the Windows service are covered by
# `test_windows_service.py`, and the catalog check asks for a test for each of them.
SERVICE_SUITE_READY = True

# The one test file whose tests run only under the service driver. Every other test file runs
# under both drivers, except the tests that say otherwise with `@pytest.mark.platforms(...)`.
SERVICE_TEST_FILE = "test_windows_service.py"

_MODULES = (
    setup_startup,
    detection,
    upload_auto,
    upload_queue,
    heartbeat_status,
    events,
    registration_tokens,
    config_sync,
    settings_migration,
    local_deletion,
    shutdown,
    self_update,
    windows_service,
)

MACHINES: tuple[str, ...] = tuple(module.MACHINE for module in _MODULES)


def _collect() -> tuple[Transition, ...]:
    collected: list[Transition] = []
    seen: dict[str, str] = {}
    for module in _MODULES:
        for transition in module.TRANSITIONS:
            if transition.machine != module.MACHINE:
                raise ValueError(
                    f"{transition.id} says machine {transition.machine!r} but lives in "
                    f"{module.__name__}"
                )
            if transition.id in seen:
                raise ValueError(
                    f"Transition id {transition.id!r} is in both {seen[transition.id]} "
                    f"and {module.__name__}"
                )
            seen[transition.id] = module.__name__
            collected.append(transition)
    return tuple(collected)


ALL_TRANSITIONS: tuple[Transition, ...] = _collect()
BY_ID: dict[str, Transition] = {t.id: t for t in ALL_TRANSITIONS}


def get(transition_id: str) -> Transition:
    """The transition with this ID. Raises ``KeyError`` for an unknown ID."""
    return BY_ID[transition_id]


def transitions_for(machine: str) -> tuple[Transition, ...]:
    """The transitions of one machine (``"detection"``, ``"shutdown"``, ...)."""
    if machine not in MACHINES:
        raise KeyError(f"Unknown machine {machine!r}; use one of {MACHINES}")
    return tuple(t for t in ALL_TRANSITIONS if t.machine == machine)

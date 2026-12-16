"""Unit tests for the Windows service module.

The service module imports ``win32service``, ``win32serviceutil``,
``winreg``, and ``servicemanager`` lazily inside each function so it can
be imported on any platform. These tests exploit that by injecting
``MagicMock`` stand-ins via ``sys.modules`` *before* importing
``data_hub_watcher.service``, then exercise:

* the SCM-facing helpers (``install_service``, ``uninstall_service``,
  ``start_service``, ``stop_service``, ``_configure_recovery``,
  ``query_service_status``) by asserting on the arguments passed to the
  fake win32 modules; and
* the testable startup body ``_run_service_loop`` by patching the
  side-effecting collaborators (config loader, ``DataHubClient``,
  ``build_runtime`` / ``start_runtime`` / ``stop_runtime``) and a fake
  ``servicemanager`` object.

This locks in regressions of the kind that have historically shipped to
production lab PCs (delayed-start + non-crash failure flags, network
dependencies, manual-mode wiring) without needing a Windows runner.
"""

from __future__ import annotations
import importlib
import logging
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest.mock import MagicMock

import click
import pytest
import yaml

from data_hub_watcher import runtime as _runtime_module
from data_hub_watcher.api_client import ApiError
from data_hub_watcher.config_io import load_config as real_load_config
from data_hub_watcher.constants import DEREGISTERED_MESSAGE, STOP_BUDGET_SECONDS
from data_hub_watcher.events import EventType
from data_hub_watcher.models import (
    ApiErrorDetail,
    ConfigChecksumResponse,
    InstrumentConfig,
    InstrumentDetailResponse,
    RunDetectionConfig,
    RunningConfig,
)
from data_hub_watcher.remote_config import settings_dict
from data_hub_watcher.state import AppliedConfig, StateDB

# The runtime functions as they are, for the tests that run the service over a real runtime. The
# `harness` fixture replaces them with stand-ins.
_REAL_BUILD_RUNTIME = _runtime_module.build_runtime
_REAL_START_RUNTIME = _runtime_module.start_runtime
_REAL_STOP_RUNTIME = _runtime_module.stop_runtime

# Real winreg.REG_SZ and win32service.SERVICE_RUNNING values. Using the
# real numeric values lets ``query_service_status`` look them up in its
# state_map keyed on those constants without having to special-case the
# fakes.
_REG_SZ = 1
_SERVICE_RUNNING = 4
_SERVICE_STOPPED = 1


def _make_win32_fakes() -> dict[str, ModuleType]:
    """Build ``sys.modules`` stand-ins for the four win32 modules.

    Each returned mock pre-populates the constants the service module
    actually reads (e.g. ``ws.SERVICE_AUTO_START``, ``winreg.REG_SZ``)
    with concrete values so callers can assert on them.
    """
    winreg = MagicMock(name="winreg")
    winreg.HKEY_LOCAL_MACHINE = "HKLM"
    winreg.KEY_SET_VALUE = "KEY_SET_VALUE"
    winreg.KEY_QUERY_VALUE = "KEY_QUERY_VALUE"
    winreg.REG_SZ = _REG_SZ

    ws = MagicMock(name="win32service")
    ws.SERVICE_AUTO_START = "SERVICE_AUTO_START"
    ws.SC_MANAGER_ALL_ACCESS = "SC_MANAGER_ALL_ACCESS"
    ws.SC_MANAGER_CONNECT = "SC_MANAGER_CONNECT"
    ws.SERVICE_ALL_ACCESS = "SERVICE_ALL_ACCESS"
    ws.SERVICE_QUERY_STATUS = "SERVICE_QUERY_STATUS"
    ws.SERVICE_CONFIG_FAILURE_ACTIONS = "SERVICE_CONFIG_FAILURE_ACTIONS"
    ws.SERVICE_CONFIG_FAILURE_ACTIONS_FLAG = "SERVICE_CONFIG_FAILURE_ACTIONS_FLAG"
    ws.SERVICE_STOPPED = _SERVICE_STOPPED
    ws.SERVICE_START_PENDING = 2
    ws.SERVICE_STOP_PENDING = 3
    ws.SERVICE_RUNNING = _SERVICE_RUNNING
    ws.SERVICE_CONTINUE_PENDING = 5
    ws.SERVICE_PAUSE_PENDING = 6
    ws.SERVICE_PAUSED = 7
    # The real values of the controls and of the bits that say which a service accepts
    # (winsvc.h). The service class's tests read them through the framework fake below.
    ws.SERVICE_CONTROL_STOP = 1
    ws.SERVICE_CONTROL_SHUTDOWN = 5
    ws.SERVICE_CONTROL_PRESHUTDOWN = 0x0F
    ws.SERVICE_ACCEPT_STOP = 0x1
    ws.SERVICE_ACCEPT_SHUTDOWN = 0x4
    ws.SERVICE_ACCEPT_PRESHUTDOWN = 0x100

    win32serviceutil = MagicMock(name="win32serviceutil")
    servicemanager = MagicMock(name="servicemanager")

    # ``pywintypes.error`` is the base SCM exception type. The real class
    # is ``(winerror, funcname, strerror)`` and exposes ``.winerror`` as
    # an attribute. Using a real subclass of Exception (rather than a
    # MagicMock) means the service module's ``except pywintypes.error``
    # actually catches it instead of letting it through as a plain Mock.
    class _PyWinError(Exception):
        def __init__(self, winerror: int, funcname: str = "", strerror: str = "") -> None:
            super().__init__(winerror, funcname, strerror)
            self.winerror = winerror
            self.funcname = funcname
            self.strerror = strerror

    pywintypes = MagicMock(name="pywintypes")
    pywintypes.error = _PyWinError

    return {
        "winreg": winreg,
        "win32service": ws,
        "win32serviceutil": win32serviceutil,
        "servicemanager": servicemanager,
        "pywintypes": pywintypes,
    }


@pytest.fixture
def service_module(monkeypatch: pytest.MonkeyPatch) -> Iterator[ModuleType]:
    """Reload ``data_hub_watcher.service`` with fresh win32 fakes.

    Each test gets its own set of fakes so call counts and recorded
    arguments are isolated. The fakes are injected into ``sys.modules``
    before the reload so that the lazy ``import`` statements inside
    each function pick them up.
    """
    fakes = _make_win32_fakes()
    for name, mod in fakes.items():
        monkeypatch.setitem(sys.modules, name, mod)

    import data_hub_watcher.service as svc

    reloaded = importlib.reload(svc)
    yield reloaded
    # Reload once more on teardown with the real (or absent) win32
    # modules popped so other tests don't see stale state. monkeypatch
    # automatically restores sys.modules.
    importlib.reload(svc)


# --- Registry round-trip + helpers ------------------------------------------


class TestRegistryRoundTrip:
    """``_store_paths_in_registry`` + ``_read_paths_from_registry`` form a pair."""

    def test_store_then_read_returns_same_paths(self, service_module: ModuleType) -> None:
        winreg = sys.modules["winreg"]
        config_path = Path("C:/data-hub/config.yaml")
        env_path = Path("C:/data-hub/.env.staging")

        # Build a fake registry key that records writes and replays them
        # for the corresponding read.
        stored: dict[str, str] = {}
        fake_key = MagicMock(name="reg_key")
        winreg.OpenKey.return_value = fake_key

        def _set(key: Any, name: str, _reserved: int, _type: int, value: str) -> None:
            stored[name] = value

        def _query(key: Any, name: str) -> tuple[str, int]:
            return stored[name], _REG_SZ

        winreg.SetValueEx.side_effect = _set
        winreg.QueryValueEx.side_effect = _query

        service_module._store_paths_in_registry(config_path, env_path)
        got_cfg, got_env = service_module._read_paths_from_registry()

        assert got_cfg == config_path
        assert got_env == env_path

    def test_store_writes_under_hklm_with_set_value_access(
        self, service_module: ModuleType
    ) -> None:
        winreg = sys.modules["winreg"]
        winreg.OpenKey.return_value = MagicMock()

        service_module._store_paths_in_registry(Path("c.yaml"), Path("e.env"))

        winreg.OpenKey.assert_called_once_with(
            "HKLM",
            service_module._REG_KEY,
            0,
            "KEY_SET_VALUE",
        )
        names_written = [call.args[1] for call in winreg.SetValueEx.call_args_list]
        assert names_written == [
            service_module._REG_CONFIG_PATH,
            service_module._REG_ENV_PATH,
        ]
        # Both writes use the string registry value type.
        for call in winreg.SetValueEx.call_args_list:
            assert call.args[3] == _REG_SZ

    def test_delete_paths_silently_ignores_missing_key(self, service_module: ModuleType) -> None:
        winreg = sys.modules["winreg"]
        winreg.OpenKey.side_effect = OSError("key not found")

        # Must not raise even if the key doesn't exist.
        service_module._delete_paths_from_registry()

        winreg.DeleteValue.assert_not_called()

    def test_delete_paths_removes_both_values(self, service_module: ModuleType) -> None:
        winreg = sys.modules["winreg"]
        winreg.OpenKey.return_value = MagicMock()

        service_module._delete_paths_from_registry()

        deleted_names = [call.args[1] for call in winreg.DeleteValue.call_args_list]
        assert deleted_names == [
            service_module._REG_CONFIG_PATH,
            service_module._REG_ENV_PATH,
        ]


class TestRewriteServiceEnvPath:
    """`_rewrite_service_env_path` updates only `EnvPath`, keeping `ConfigPath`."""

    def test_rewrites_env_path_preserving_config_path(self, service_module: ModuleType) -> None:
        winreg = sys.modules["winreg"]
        stored: dict[str, str] = {}
        winreg.OpenKey.return_value = MagicMock(name="reg_key")

        def _set(key: Any, name: str, _reserved: int, _type: int, value: str) -> None:
            stored[name] = value

        def _query(key: Any, name: str) -> tuple[str, int]:
            return stored[name], _REG_SZ

        winreg.SetValueEx.side_effect = _set
        winreg.QueryValueEx.side_effect = _query

        service_module._store_paths_in_registry(
            Path("C:/data-hub/config.yaml"), Path("C:/data-hub/.env.staging")
        )

        service_module._rewrite_service_env_path(Path("C:/data-hub/.env.production"))

        config_path, env_path = service_module._read_paths_from_registry()
        assert config_path == Path("C:/data-hub/config.yaml")
        assert env_path == Path("C:/data-hub/.env.production")

    def test_no_installed_service_is_a_noop(self, service_module: ModuleType) -> None:
        # A CLI-only host has no registry key; the switch must not fail there.
        winreg = sys.modules["winreg"]
        winreg.OpenKey.side_effect = OSError("key not found")

        service_module._rewrite_service_env_path(Path("C:/data-hub/.env.production"))

        winreg.SetValueEx.assert_not_called()


# --- install_service argument shape -----------------------------------------


class TestInstallService:
    """``install_service`` must register the service with very specific kwargs.

    The exact shape is what makes a freshly-rebooted lab PC bring the
    watcher back up reliably (delayed start + network deps + recovery).
    Regressions here have repeatedly broken production.
    """

    def test_install_passes_expected_kwargs_to_win32serviceutil(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        win32serviceutil = sys.modules["win32serviceutil"]
        sys.modules["winreg"].OpenKey.return_value = MagicMock()
        # The upgrade-worker registration is exercised in its own
        # test below; this test only cares about the SCM kwargs and
        # would otherwise try to invoke the real `schtasks.exe`.
        monkeypatch.setattr(service_module, "_install_upgrade_worker", lambda _config_dir: None)

        service_module.install_service(Path("c.yaml"), Path("e.env"))

        win32serviceutil.InstallService.assert_called_once()
        kwargs = win32serviceutil.InstallService.call_args.kwargs
        assert kwargs["pythonClassString"] == ("data_hub_watcher.service.DataHubWatcherService")
        assert kwargs["serviceName"] == service_module.SERVICE_NAME
        assert kwargs["displayName"] == service_module.SERVICE_DISPLAY_NAME
        assert kwargs["startType"] == "SERVICE_AUTO_START"
        assert kwargs["serviceDeps"] == ["Tcpip", "Dnscache"]
        assert kwargs["exeArgs"] == "-m data_hub_watcher.service"
        assert kwargs["delayedstart"] is True
        assert kwargs["description"] == service_module.SERVICE_DESCRIPTION

    def test_install_persists_paths_and_configures_recovery(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        sys.modules["winreg"].OpenKey.return_value = MagicMock()
        store_calls: list[tuple[Path, Path]] = []
        recovery_calls: list[None] = []
        worker_calls: list[Path] = []

        monkeypatch.setattr(
            service_module,
            "_store_paths_in_registry",
            lambda p, e: store_calls.append((p, e)),
        )
        monkeypatch.setattr(
            service_module,
            "_configure_recovery",
            lambda: recovery_calls.append(None),
        )
        monkeypatch.setattr(
            service_module,
            "_install_upgrade_worker",
            lambda config_dir: worker_calls.append(config_dir),
        )

        service_module.install_service(Path("c.yaml"), Path("e.env"))

        assert store_calls == [(Path("c.yaml"), Path("e.env"))]
        assert recovery_calls == [None]
        # Critical regression guard: `install_service` must always
        # register the upgrade worker, AND it must register it
        # against the operator's chosen config directory rather than
        # the import-time ``DEFAULT_CONFIG_DIR``. The latter resolves
        # to the SYSTEM profile when the running service later writes
        # sentinels (under LocalSystem), so a worker template baked
        # against ``DEFAULT_CONFIG_DIR`` would read from one
        # directory while the service writes to another and every
        # auto-update tick would silently no-op.
        assert worker_calls == [Path("c.yaml").parent]


class TestInstallUpgradeWorker:
    """The upgrade-worker scheduled task is wired in alongside the SCM bits.

    These tests exercise the small ``_install_upgrade_worker`` /
    ``_uninstall_upgrade_worker`` helpers directly, mocking out the
    schtasks + filesystem side-effects so we assert on the call
    contract rather than touching the real system.
    """

    def test_install_writes_script_and_registers_task(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        install_calls: list[Path] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.install_upgrade_task",
            lambda script_path: install_calls.append(script_path),
        )
        # `_install_upgrade_worker` resolves the operator's uv path
        # and tool dirs at install time so the SYSTEM-running worker
        # later forces uv to install in place at the operator's
        # profile via UV_TOOL_DIR / UV_TOOL_BIN_DIR overrides. Stub
        # both so the test doesn't depend on a real uv install.
        operator_tool_dir = tmp_path / "tools"
        operator_tool_bin_dir = tmp_path / "bin"
        monkeypatch.setattr(
            "data_hub_watcher.self_update._resolve_uv_executable",
            lambda: (str(tmp_path / "uv.exe"), [str(tmp_path / "uv.exe")]),
        )
        monkeypatch.setattr(
            "data_hub_watcher.upgrade_worker.resolve_uv_tool_dirs",
            lambda _uv: (operator_tool_dir, operator_tool_bin_dir),
        )

        service_module._install_upgrade_worker(tmp_path)

        # Script is on disk under the supplied config dir, NOT under
        # ``DEFAULT_CONFIG_DIR`` — the explicit-config-dir contract
        # is what makes the worker template consistent with the
        # running service when the two execute under different user
        # accounts (operator-user install vs LocalSystem service).
        from data_hub_watcher.upgrade_worker import upgrade_worker_script_path

        script_path = upgrade_worker_script_path(tmp_path)
        assert script_path.exists()
        rendered = script_path.read_text(encoding="utf-8")
        assert "Stop-Service" in rendered
        # The rendered template MUST bake in sentinel paths under
        # the supplied config dir — anything else means the running
        # service (which writes sentinels to its own resolved
        # ``config_dir``) would write to a different directory than
        # the worker reads from, and every auto-update silently
        # no-ops with "no request sentinel".
        assert str(tmp_path / ".upgrade-request.json") in rendered
        assert str(tmp_path / ".upgrade-result.json") in rendered
        # The operator's tool dirs must be baked in too — without the
        # UV_TOOL_DIR override the SYSTEM-running worker installs to
        # the wrong profile and the upgrade silently no-ops at the
        # next service restart even though uv exited 0.
        assert str(operator_tool_dir) in rendered
        assert str(operator_tool_bin_dir) in rendered
        assert "$env:UV_TOOL_DIR" in rendered
        assert "$env:UV_TOOL_BIN_DIR" in rendered
        # Task installer was handed the same path.
        assert install_calls == [script_path]

    def test_install_raises_when_uv_cannot_be_located(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # A `service install` on a host without uv on PATH and without
        # uv in any of the sys.prefix-derived candidates must fail
        # loudly here — proceeding would render a template against
        # default tool dirs, which under SYSTEM would silently install
        # future upgrades into the wrong profile.
        from data_hub_watcher.self_update import UvExecutableNotFoundError

        monkeypatch.setattr(
            "data_hub_watcher.self_update._resolve_uv_executable",
            lambda: (None, ["/no/such/uv"]),
        )

        with pytest.raises(UvExecutableNotFoundError):
            service_module._install_upgrade_worker(tmp_path)

    def test_install_raises_when_uv_tool_dir_lookup_fails(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # Same loud-failure rule for the second half of the lookup:
        # if `uv tool dir` itself can't tell us where the operator's
        # tool venvs live, we have no business rendering a worker
        # template that pretends to know.
        from data_hub_watcher.upgrade_worker import UvToolDirResolutionError

        monkeypatch.setattr(
            "data_hub_watcher.self_update._resolve_uv_executable",
            lambda: (str(tmp_path / "uv.exe"), [str(tmp_path / "uv.exe")]),
        )

        def boom(_uv: str) -> tuple[Path, Path]:
            raise UvToolDirResolutionError(["uv", "tool", "dir"], stderr="nope")

        monkeypatch.setattr(
            "data_hub_watcher.upgrade_worker.resolve_uv_tool_dirs",
            boom,
        )

        with pytest.raises(UvToolDirResolutionError):
            service_module._install_upgrade_worker(tmp_path)

    def test_uninstall_removes_task_and_script(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        from data_hub_watcher.upgrade_worker import upgrade_worker_script_path

        script_path = upgrade_worker_script_path(tmp_path)
        script_path.parent.mkdir(parents=True, exist_ok=True)
        script_path.write_text("# stub", encoding="utf-8")

        uninstall_calls: list[None] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.uninstall_upgrade_task",
            lambda: uninstall_calls.append(None),
        )

        service_module._uninstall_upgrade_worker(tmp_path)

        assert uninstall_calls == [None]
        assert not script_path.exists()

    def test_uninstall_swallows_scheduled_task_errors(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # A half-installed host or one where Task Scheduler refuses to
        # talk to us must not block ``service uninstall`` — leaving
        # the host with a partially-uninstalled service is strictly
        # worse than silently missing the worker cleanup.
        from data_hub_watcher.scheduled_task import ScheduledTaskError

        def boom() -> None:
            raise ScheduledTaskError("nope", argv=["schtasks.exe"], stderr="rpc dead")

        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.uninstall_upgrade_task",
            boom,
        )
        # Must not raise.
        service_module._uninstall_upgrade_worker(tmp_path)


class TestRepairUpgradeWorkerOnStartup:
    """The startup self-repair re-installs the task when it goes missing.

    Lab PCs that auto-update into the worker-aware code without an
    explicit ``service install`` first won't have the task registered.
    The startup hook fixes this on the next service tick so the next
    auto-update can succeed.
    """

    def test_repair_skipped_when_task_already_registered(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        monkeypatch.setattr("data_hub_watcher.scheduled_task.task_exists", lambda: True)
        install_calls: list[Path] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.install_upgrade_task",
            lambda script_path: install_calls.append(script_path),
        )

        service_module._repair_upgrade_worker_if_missing(tmp_path)

        assert install_calls == []

    def test_repair_re_registers_when_task_missing_and_script_present(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # A pre-existing rendered script means a previous valid
        # `service install` ran in operator context and captured the
        # right uv tool dirs. Re-registering the task to point at
        # that script is the safe self-repair — no need to re-render.
        from data_hub_watcher.upgrade_worker import upgrade_worker_script_path

        script_path = upgrade_worker_script_path(tmp_path)
        script_path.parent.mkdir(parents=True, exist_ok=True)
        script_path.write_text("# previously rendered worker", encoding="utf-8")

        monkeypatch.setattr("data_hub_watcher.scheduled_task.task_exists", lambda: False)
        install_calls: list[Path] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.install_upgrade_task",
            lambda script_path: install_calls.append(script_path),
        )

        service_module._repair_upgrade_worker_if_missing(tmp_path)

        # Task is re-registered against the existing script.
        assert install_calls == [script_path]
        # CRITICAL: existing script content is NOT overwritten — the
        # operator's UV_TOOL_DIR / UV_TOOL_BIN_DIR baked at install
        # time must be preserved. Re-rendering under SYSTEM (which
        # is what runs the repair) would resolve the wrong tool dirs
        # and silently break future auto-updates.
        assert script_path.read_text(encoding="utf-8") == "# previously rendered worker"

    def test_repair_punts_when_task_and_script_both_missing(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        # Without a rendered script on disk we have no way to
        # reconstruct the operator's UV_TOOL_DIR from a SYSTEM
        # context. Re-rendering with whatever LocalSystem's
        # `uv tool dir` would return bakes in the wrong profile and
        # silently corrupts future auto-updates. The only safe move
        # is to log a clear pointer at `service reinstall` and punt;
        # the next auto-update tick will fail loudly with a usable
        # error.
        monkeypatch.setattr("data_hub_watcher.scheduled_task.task_exists", lambda: False)
        install_calls: list[Path] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.install_upgrade_task",
            lambda script_path: install_calls.append(script_path),
        )

        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.service"):
            service_module._repair_upgrade_worker_if_missing(tmp_path)

        # No re-registration happened — punted to operator action.
        assert install_calls == []
        # …and the operator-facing message points at the recovery
        # command, not a bare error code. The helper now routes
        # through ``logger.warning`` so the Event-Log handler picks
        # it up only when one is attached (service path); tests
        # assert on the stdlib log record directly.
        warnings_ = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings_) == 1
        assert "service reinstall" in warnings_[0].getMessage()

    def test_repair_swallows_query_errors(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        # If we can't even query Task Scheduler we should NOT block
        # service startup — the host should keep running its current
        # version and surface the issue as a logged warning + the
        # next auto-update event.
        from data_hub_watcher.scheduled_task import ScheduledTaskError

        def boom() -> bool:
            raise ScheduledTaskError("rpc dead")

        monkeypatch.setattr("data_hub_watcher.scheduled_task.task_exists", boom)
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.service"):
            # Must not raise.
            service_module._repair_upgrade_worker_if_missing(tmp_path)
        warnings_ = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings_) == 1

    def test_repair_swallows_install_failures(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        from data_hub_watcher.scheduled_task import ScheduledTaskError
        from data_hub_watcher.upgrade_worker import upgrade_worker_script_path

        # Need an existing script for the repair to attempt task
        # registration; the failure is on `install_upgrade_task`.
        script_path = upgrade_worker_script_path(tmp_path)
        script_path.parent.mkdir(parents=True, exist_ok=True)
        script_path.write_text("# previously rendered worker", encoding="utf-8")

        monkeypatch.setattr("data_hub_watcher.scheduled_task.task_exists", lambda: False)

        def boom(script_path: Path) -> None:
            raise ScheduledTaskError("Access is denied")

        monkeypatch.setattr("data_hub_watcher.scheduled_task.install_upgrade_task", boom)
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.service"):
            # Must not raise even when re-registration fails.
            service_module._repair_upgrade_worker_if_missing(tmp_path)
        warnings_ = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings_) == 1


# --- _configure_recovery actions + non-crash failure flag --------------------


class TestConfigureRecovery:
    """Lock in the recovery contract added in commit 1712c70.

    The watcher's two-restart-then-stop policy + the
    ``fFailureActionsOnNonCrashFailures`` flag are what make a lab PC
    survive a transient API outage at boot. Without the flag, the SCM
    treats our ``SystemExit(1)`` as a graceful stop.
    """

    def test_configure_recovery_sets_two_restarts_then_no_action(
        self, service_module: ModuleType
    ) -> None:
        ws = sys.modules["win32service"]
        fake_scm = MagicMock(name="scm_handle")
        fake_svc = MagicMock(name="service_handle")
        ws.OpenSCManager.return_value = fake_scm
        ws.OpenService.return_value = fake_svc

        service_module._configure_recovery()

        ws.OpenSCManager.assert_called_once_with(None, None, "SC_MANAGER_ALL_ACCESS")
        ws.OpenService.assert_called_once_with(
            fake_scm, service_module.SERVICE_NAME, "SERVICE_ALL_ACCESS"
        )

        # Two ChangeServiceConfig2 calls: one for the actions, one for the flag.
        assert ws.ChangeServiceConfig2.call_count == 2
        actions_call, flag_call = ws.ChangeServiceConfig2.call_args_list

        # First call: failure-actions list.
        assert actions_call.args[1] == "SERVICE_CONFIG_FAILURE_ACTIONS"
        actions_payload = actions_call.args[2]
        assert actions_payload["ResetPeriod"] == 86400
        assert actions_payload["Actions"] == [
            (1, 60_000),
            (1, 120_000),
            (0, 0),
        ]

        # Second call: the non-crash failure flag must be enabled. This
        # is the bit that makes the SCM honour our SystemExit(1) as a
        # failure and trigger the actions above.
        assert flag_call.args[1] == "SERVICE_CONFIG_FAILURE_ACTIONS_FLAG"
        assert flag_call.args[2] == {"fFailureActionsOnNonCrashFailures": True}

    def test_configure_recovery_closes_handles(self, service_module: ModuleType) -> None:
        ws = sys.modules["win32service"]
        fake_scm = MagicMock()
        fake_svc = MagicMock()
        ws.OpenSCManager.return_value = fake_scm
        ws.OpenService.return_value = fake_svc

        service_module._configure_recovery()

        # Both handles must be closed even on the happy path.
        closed = [call.args[0] for call in ws.CloseServiceHandle.call_args_list]
        assert fake_svc in closed
        assert fake_scm in closed


# --- uninstall / start / stop ------------------------------------------------


class TestServiceLifecycle:
    def test_uninstall_stops_clears_registry_and_removes(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        win32serviceutil = sys.modules["win32serviceutil"]
        delete_calls: list[None] = []
        worker_calls: list[Path] = []
        config_path = tmp_path / "config.yaml"
        env_path = tmp_path / ".env.staging"
        monkeypatch.setattr(
            service_module,
            "_delete_paths_from_registry",
            lambda: delete_calls.append(None),
        )
        monkeypatch.setattr(
            service_module,
            "_read_paths_from_registry",
            lambda: (config_path, env_path),
        )
        monkeypatch.setattr(
            service_module,
            "_uninstall_upgrade_worker",
            lambda config_dir: worker_calls.append(config_dir),
        )

        service_module.uninstall_service()

        win32serviceutil.StopService.assert_called_once_with(service_module.SERVICE_NAME)
        assert delete_calls == [None]
        # Uninstall must also tear down the upgrade worker so a
        # subsequent reinstall starts from a clean slate, AND it must
        # do so against the registry-resolved config dir rather than
        # whatever ``DEFAULT_CONFIG_DIR`` resolves to in the current
        # process. Otherwise the script can be left behind under the
        # operator's profile when uninstall happens to run under a
        # different account.
        assert worker_calls == [config_path.parent]
        win32serviceutil.RemoveService.assert_called_once_with(service_module.SERVICE_NAME)

    def test_uninstall_falls_back_to_default_when_registry_missing(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # A partial install (registry key gone but service still
        # registered, or a pre-registry-storage build) must not block
        # uninstall — fall back to ``DEFAULT_CONFIG_DIR`` so the
        # cleanup is at least best-effort.
        win32serviceutil = sys.modules["win32serviceutil"]
        worker_calls: list[Path] = []
        monkeypatch.setattr(service_module, "_delete_paths_from_registry", lambda: None)

        def boom() -> tuple[Path, Path]:
            raise OSError("registry key missing")

        monkeypatch.setattr(service_module, "_read_paths_from_registry", boom)
        monkeypatch.setattr(
            service_module,
            "_uninstall_upgrade_worker",
            lambda config_dir: worker_calls.append(config_dir),
        )

        service_module.uninstall_service()

        assert worker_calls == [service_module.DEFAULT_CONFIG_DIR]
        win32serviceutil.RemoveService.assert_called_once()

    def test_uninstall_swallows_stop_errors(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        win32serviceutil = sys.modules["win32serviceutil"]
        win32serviceutil.StopService.side_effect = RuntimeError("not running")
        monkeypatch.setattr(service_module, "_delete_paths_from_registry", lambda: None)
        monkeypatch.setattr(
            service_module,
            "_read_paths_from_registry",
            lambda: (tmp_path / "config.yaml", tmp_path / ".env.staging"),
        )
        monkeypatch.setattr(service_module, "_uninstall_upgrade_worker", lambda _config_dir: None)

        # Even if StopService raises (e.g. service already stopped or
        # doesn't exist), uninstall must still proceed to RemoveService.
        service_module.uninstall_service()

        win32serviceutil.RemoveService.assert_called_once()

    def test_start_service_delegates(self, service_module: ModuleType) -> None:
        win32serviceutil = sys.modules["win32serviceutil"]
        service_module.start_service()
        win32serviceutil.StartService.assert_called_once_with(service_module.SERVICE_NAME)

    def test_stop_service_delegates(self, service_module: ModuleType) -> None:
        win32serviceutil = sys.modules["win32serviceutil"]
        service_module.stop_service()
        win32serviceutil.StopService.assert_called_once_with(service_module.SERVICE_NAME)


# --- wait_for_service_removed -----------------------------------------------


class TestWaitForServiceRemoved:
    """Polls SCM until DeleteService finalises.

    The SCM marks the service for deletion synchronously but only
    finishes the delete once every open handle is closed.  Without the
    poll, ``service reinstall`` races into ``CreateService`` and dies
    with the inscrutable error 1072 ("marked for deletion") whenever a
    Services console (services.msc) or AV agent has the service open on
    the host.
    """

    @staticmethod
    def _patch_clock(monkeypatch: pytest.MonkeyPatch, service_module: ModuleType) -> list[float]:
        """Replace ``time.monotonic`` / ``time.sleep`` with a deterministic clock.

        Returns the list backing the clock so individual tests can
        observe how many "ticks" the loop ran for.
        """
        clock = [0.0]

        def fake_monotonic() -> float:
            return clock[0]

        def fake_sleep(seconds: float) -> None:
            clock[0] += seconds

        monkeypatch.setattr(service_module.time, "monotonic", fake_monotonic)
        monkeypatch.setattr(service_module.time, "sleep", fake_sleep)
        return clock

    def test_returns_true_immediately_when_service_does_not_exist(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        ws = sys.modules["win32service"]
        pywintypes = sys.modules["pywintypes"]
        ws.OpenSCManager.return_value = MagicMock(name="scm")
        ws.OpenService.side_effect = pywintypes.error(1060, "OpenService", "does not exist")

        clock = self._patch_clock(monkeypatch, service_module)
        result = service_module.wait_for_service_removed(timeout_seconds=5.0)

        assert result is True
        assert ws.OpenService.call_count == 1
        # No retries needed -> no time spent waiting.
        assert clock[0] == 0.0
        # SCM handle must be closed even on the fast-path success.
        ws.CloseServiceHandle.assert_called_once_with(ws.OpenSCManager.return_value)

    def test_polls_until_service_disappears(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        ws = sys.modules["win32service"]
        pywintypes = sys.modules["pywintypes"]
        scm_handle = MagicMock(name="scm")
        svc_handle = MagicMock(name="svc")
        ws.OpenSCManager.return_value = scm_handle

        # Three "still marked for deletion" responses, then the service
        # is finally gone. The loop must close its OpenService handle on
        # each successful open so it doesn't itself become the thing
        # holding deletion open.
        responses: list[Any] = [
            svc_handle,
            svc_handle,
            svc_handle,
            pywintypes.error(1060, "OpenService", "does not exist"),
        ]

        def open_service(*_args: Any, **_kwargs: Any) -> Any:
            r = responses.pop(0)
            if isinstance(r, Exception):
                raise r
            return r

        ws.OpenService.side_effect = open_service

        self._patch_clock(monkeypatch, service_module)
        result = service_module.wait_for_service_removed(
            timeout_seconds=10.0, poll_interval_seconds=0.5
        )

        assert result is True
        assert ws.OpenService.call_count == 4
        # Service handle closed once per successful open (3) + SCM
        # handle closed once at the end = 4 total.
        close_targets = [c.args[0] for c in ws.CloseServiceHandle.call_args_list]
        assert close_targets.count(svc_handle) == 3
        assert close_targets.count(scm_handle) == 1

    def test_returns_false_after_timeout(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        ws = sys.modules["win32service"]
        ws.OpenSCManager.return_value = MagicMock(name="scm")
        # Service stays openable forever -> we should give up cleanly.
        ws.OpenService.return_value = MagicMock(name="svc")

        self._patch_clock(monkeypatch, service_module)
        result = service_module.wait_for_service_removed(
            timeout_seconds=2.0, poll_interval_seconds=0.5
        )

        assert result is False
        # SCM handle must still be released so we don't leak it back to
        # the caller (who will likely retry).
        assert any(
            c.args[0] is ws.OpenSCManager.return_value for c in ws.CloseServiceHandle.call_args_list
        )

    def test_unrelated_pywin_error_propagates(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # Access denied (5) is the kind of error operators need to see —
        # silently swallowing it would mask a permissions problem.
        ws = sys.modules["win32service"]
        pywintypes = sys.modules["pywintypes"]
        ws.OpenSCManager.return_value = MagicMock(name="scm")
        ws.OpenService.side_effect = pywintypes.error(5, "OpenService", "Access is denied")

        self._patch_clock(monkeypatch, service_module)

        with pytest.raises(pywintypes.error) as excinfo:
            service_module.wait_for_service_removed(timeout_seconds=2.0)

        assert excinfo.value.winerror == 5
        # Even on the error path the SCM handle must be released.
        ws.CloseServiceHandle.assert_called_once_with(ws.OpenSCManager.return_value)


# --- query_service_status ----------------------------------------------------


class TestQueryServiceStatus:
    def test_running_state_returns_pid(self, service_module: ModuleType) -> None:
        ws = sys.modules["win32service"]
        ws.OpenSCManager.return_value = MagicMock()
        ws.OpenService.return_value = MagicMock()
        ws.QueryServiceStatusEx.return_value = {
            "CurrentState": _SERVICE_RUNNING,
            "ProcessId": 4321,
        }

        result = service_module.query_service_status()

        assert result == {
            "service_name": service_module.SERVICE_NAME,
            "state": "running",
            "pid": 4321,
        }

    def test_stopped_state_returns_none_pid(self, service_module: ModuleType) -> None:
        ws = sys.modules["win32service"]
        ws.OpenSCManager.return_value = MagicMock()
        ws.OpenService.return_value = MagicMock()
        # Real services often report a stale pid even when stopped; the
        # code must zero it out so callers don't show a phantom process.
        ws.QueryServiceStatusEx.return_value = {
            "CurrentState": _SERVICE_STOPPED,
            "ProcessId": 9999,
        }

        result = service_module.query_service_status()

        assert result["state"] == "stopped"
        assert result["pid"] is None


# --- _run_service_loop -------------------------------------------------------


def _make_config(
    tmp_path: Path,
    *,
    watcher_id: str | None = "w-test",
    environment: str = "staging",
) -> RunningConfig:
    """Build a minimal valid `RunningConfig` rooted in *tmp_path*.

    Mirrors the helper in ``test_runtime.py`` so the two suites share
    the same fixture shape.
    """
    watch_dir = tmp_path / "data"
    watch_dir.mkdir()
    (watch_dir / "RUN001_sample.csv").write_text("a,b\n1,2\n")
    instrument = InstrumentConfig(
        id="test-instrument",
        watch_directory=watch_dir,
        file_patterns=["*.csv"],
        upload_mode="auto",
        run_detection=RunDetectionConfig(pattern=r"^([^_]+)", recursive=False),
    )
    return RunningConfig(
        version=1,
        environment=environment,  # ty: ignore[invalid-argument-type]
        api_base_urls={environment: f"https://{environment}.example.test/api/v1"},
        watcher_ids={environment: watcher_id} if watcher_id else {},
        instrument=instrument,
    )


def _make_instrument_detail(status: str = "active") -> InstrumentDetailResponse:
    return InstrumentDetailResponse(
        id="test-instrument",
        display_name="Test Instrument",
        status=status,  # ty: ignore[invalid-argument-type]
        run_count=0,
    )


class _LoopHarness:
    """Patches the collaborators of ``_run_service_loop``.

    Keeps the patches in one place so each test only needs to override
    the one thing it cares about (failing API call, missing watcher_id,
    etc.). Returns a populated ``servicemanager`` mock so tests can
    assert which log functions were called.
    """

    def __init__(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        self.svc = service_module
        self.monkeypatch = monkeypatch
        self.tmp_path = tmp_path
        self.config_path = tmp_path / "config.yaml"
        self.env_path = tmp_path / ".env.staging"
        self.config_path.write_text("# placeholder, content is mocked away\n")
        self.env_path.write_text("")
        # The settings the service runs. `load_config` returns their connection fields, and
        # stores the settings as the watcher's record of its applied settings, as a watcher
        # that has run before has them. `seed_settings = False` leaves the record out.
        self.cfg = _make_config(tmp_path)
        self.seed_settings = True
        self.client = MagicMock(name="DataHubClient")
        self.client.get_instrument.return_value = _make_instrument_detail("active")
        self.client.get_config_checksum.return_value = None
        # No config revisions on the server, so startup has nothing to apply.
        self.client.get_latest_config_revision.return_value = None
        self.client.push_config.return_value = ConfigChecksumResponse(config_checksum="deadbeef")
        self.runtime = MagicMock(name="WatcherRuntime")
        # The supervisor owns one reporter for every runtime it builds; make it
        # the runtime's too so assertions can read either.
        self.reporter = MagicMock(name="EventReporter")
        self.runtime.reporter = self.reporter
        # Replace the auto-update plumbing fields with real Events so the
        # service loop's wait-and-test sequence behaves naturally rather
        # than always seeing truthy MagicMock attributes.
        self.runtime.shutdown_event = threading.Event()
        self.runtime.upgrade_restart_event = threading.Event()
        self.runtime.deregistered_event = threading.Event()
        # What the supervisor gave `build_runtime` as `upgrade_handoff`. A test that wants
        # an upgrade handed to the Windows worker sets `on_build` to record one on it.
        self.handoff: Any = None
        self.on_build: Callable[[Any], None] | None = None
        self.start_calls: list[Any] = []
        self.stop_calls: list[Any] = []
        # The `system_shutdown` argument of each `stop_runtime` call, in step with `stop_calls`.
        self.stop_system_shutdown: list[bool] = []
        # The `stop_reason` of each `stop_runtime` call: the `status_reason` of the final heartbeat.
        self.stop_reason: list[str | None] = []
        # The `deregistered` argument of each `stop_runtime` call.
        self.stop_deregistered: list[bool] = []
        self.sm = MagicMock(name="servicemanager")

        # Patch the registry read at the service-module level so the
        # winreg fake doesn't need to participate.
        monkeypatch.setattr(
            service_module,
            "_read_paths_from_registry",
            lambda: (self.config_path, self.env_path),
        )

        # Stub out the upgrade-worker self-repair so existing
        # ``_run_service_loop`` tests don't try to invoke ``schtasks.exe``
        # — that helper has its own dedicated test class above.
        self.repair_calls: list[Path] = []
        monkeypatch.setattr(
            service_module,
            "_repair_upgrade_worker_if_missing",
            lambda config_dir: self.repair_calls.append(config_dir),
        )

        # Patch source modules of the lazy imports inside _run_service_loop.
        from data_hub_watcher import api_client, config_io, constants, runtime

        monkeypatch.setattr(api_client, "DataHubClient", lambda *_a, **_kw: self.client)
        monkeypatch.setattr(runtime, "EventReporter", lambda *_a, **_kw: self.reporter)
        monkeypatch.setattr(config_io, "load_config", lambda _p: self.load_config())
        monkeypatch.setattr(config_io, "config_checksum", lambda _p: "deadbeef")
        # env_file_path is called with no argument in _run_service_loop;
        # return a path that's not on disk so the "if base_env != env_path
        # and base_env.exists()" branch short-circuits.
        monkeypatch.setattr(
            constants,
            "env_file_path",
            lambda environment=None: tmp_path / ".env.nonexistent",
        )

        def _build_runtime(**kw: Any) -> Any:
            self.handoff = kw["upgrade_handoff"]
            # The supervisor's event, which the real runtime shares: set it, and both the
            # supervisor's stop and the runtime's classification see a deregistered watcher.
            self.runtime.deregistered_event = kw["deregistered_event"]
            if self.on_build is not None:
                self.on_build(self.handoff)
            return self.runtime

        monkeypatch.setattr(runtime, "build_runtime", _build_runtime)
        monkeypatch.setattr(
            runtime,
            "start_runtime",
            lambda rt, started_message="", **_kw: self.start_calls.append((rt, started_message)),
        )

        def _record_stop(
            rt: Any,
            stopped_message: str = "",
            system_shutdown: bool = False,
            stop_reason: str | None = None,
            deregistered: bool = False,
        ) -> None:
            self.stop_calls.append((rt, stopped_message))
            self.stop_system_shutdown.append(system_shutdown)
            self.stop_reason.append(stop_reason)
            self.stop_deregistered.append(deregistered)

        monkeypatch.setattr(runtime, "stop_runtime", _record_stop)

        # load_dotenv is imported directly inside the function from
        # `dotenv`, so patch it on the dotenv module.
        import dotenv

        self.dotenv_calls: list[Any] = []
        monkeypatch.setattr(
            dotenv,
            "load_dotenv",
            lambda *args, **kwargs: self.dotenv_calls.append((args, kwargs)),
        )

        # Patch the file-logging side of ``logging_setup`` so the
        # service loop doesn't touch the operator's real
        # ``~/.data-hub/watcher.log``. The Event-Log handler is
        # allowed to run for real because every test below asserts
        # against ``self.sm.LogErrorMsg`` / ``LogInfoMsg`` — i.e. the
        # SCM-routing handler is the thing under test.
        from data_hub_watcher import logging_setup

        # For the tests that need the real file handler (a log file in tmp_path).
        self.real_setup_file_logging = logging_setup.setup_file_logging
        self.setup_file_logging_calls: list[None] = []

        def _fake_setup_file_logging() -> Path:
            self.setup_file_logging_calls.append(None)
            return tmp_path / "watcher.log"

        monkeypatch.setattr(logging_setup, "setup_file_logging", _fake_setup_file_logging)
        # service.py imports these symbols lazily inside
        # _run_service_loop, so patching at the source module is
        # sufficient — there's no re-export to keep in sync.

        # The service's own default has to bring the INFO lines these
        # tests assert on, so no log-level override comes from the
        # developer's shell.
        monkeypatch.delenv("DATA_HUB_WATCHER_LOG_LEVEL", raising=False)

    def load_config(self) -> Any:
        """Stand in for `config_io.load_config`: see `cfg` in `__init__`."""
        if self.seed_settings and self.cfg.watcher_id:
            db = StateDB(self.config_path.parent / f"watcher-{self.cfg.environment}.db")
            try:
                db.record_applied_config(
                    AppliedConfig(self.cfg.watcher_id, 1, settings_dict(self.cfg.instrument))
                )
            finally:
                db.close()
        return self.cfg.connection()

    def write_legacy_config(self) -> None:
        """Write `cfg` to `config_path` the way a watcher before 1.5.0 did, settings included."""
        data = self.cfg.connection().model_dump(mode="json")
        data["instrument"] = {"id": self.cfg.instrument.id, **settings_dict(self.cfg.instrument)}
        self.config_path.write_text(yaml.safe_dump(data))

    def stop_after_it_is_running(self, stop_event: threading.Event) -> None:
        """Set *stop_event* from the first `poll`, which the loop makes once the service runs.

        A stop that is already set when the loop starts is a stop that arrived during the
        start, which the service says in place of "is running".
        """
        from data_hub_watcher import runtime

        def poll(_supervisor: Any, timeout: float = 1.0) -> bool:
            stop_event.set()
            return False

        self.monkeypatch.setattr(runtime.WatcherSupervisor, "poll", poll)


@pytest.fixture
def harness(
    service_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> Iterator[_LoopHarness]:
    # Snapshot the root logger's handlers so each test's
    # ``attach_servicemanager_handler`` call doesn't leak into the
    # next test. Without this, a previous test's handler would still
    # be attached and would forward records to a stale MagicMock —
    # which is harmless for assertions on the current ``sm`` but
    # would muddy any future assertions about the root logger's
    # handler list.
    root = logging.getLogger()
    original_handlers = list(root.handlers)
    original_level = root.level
    # Where Python leaves the root logger in a new process, which is what
    # the service starts from.
    root.setLevel(logging.WARNING)
    try:
        yield _LoopHarness(service_module, monkeypatch, tmp_path)
    finally:
        for handler in root.handlers:
            if handler not in original_handlers:
                try:
                    handler.close()
                except Exception:
                    pass
        root.handlers = original_handlers
        root.setLevel(original_level)


class TestRunServiceLoopHappyPath:
    def test_full_startup_through_stop(self, harness: _LoopHarness) -> None:
        stop_event = threading.Event()
        # Pre-set the stop event so loop returns immediately after start.
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        # The full sequence ran in order:
        harness.client.get_instrument.assert_called_once_with("test-instrument")
        # The settings live in Data Hub, so nothing is pushed.
        harness.client.get_config_checksum.assert_not_called()
        harness.client.push_config.assert_not_called()
        assert len(harness.start_calls) == 1
        assert len(harness.stop_calls) == 1
        # Sanity-check the start/stop messages reach the runtime so the
        # API event log shows the boot/shutdown.
        assert "Service started" in harness.start_calls[0][1]
        assert harness.stop_calls[0][1] == "Service stopped"
        # No error logs.
        harness.sm.LogErrorMsg.assert_not_called()

    def test_overlays_env_files_in_order(self, harness: _LoopHarness) -> None:
        # base_env defaults to a non-existent path in the harness, so
        # only the registered env_path should be loaded. Make the base
        # exist to verify the overlay behaviour.
        from data_hub_watcher import constants

        base_env = harness.tmp_path / ".env.base"
        base_env.write_text("")
        harness.monkeypatch.setattr(constants, "env_file_path", lambda environment=None: base_env)

        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)

        # Two load_dotenv calls: base first (no override), then registered
        # env_path with override=True.
        assert len(harness.dotenv_calls) == 2
        first_args, first_kwargs = harness.dotenv_calls[0]
        second_args, second_kwargs = harness.dotenv_calls[1]
        assert first_args == (base_env,)
        assert "override" not in first_kwargs or first_kwargs["override"] is False
        assert second_args == (harness.env_path,)
        assert second_kwargs == {"override": True}

    def test_a_test_only_override_in_the_registered_env_file_is_announced(
        self, harness: _LoopHarness
    ) -> None:
        # The service loads its env file after the modules are imported, and
        # the package index is only read when an upgrade runs. The startup
        # announcement has to come after the load, and reach the Event Log.
        index_url = "http://127.0.0.1:8123/simple/"
        index_var = "DATA_HUB_WATCHER_INDEX_URL"

        def load_env_file(*args: Any, **kwargs: Any) -> None:
            harness.dotenv_calls.append((args, kwargs))
            if kwargs.get("override"):
                harness.monkeypatch.setenv(index_var, index_url)

        import dotenv

        harness.monkeypatch.setattr(dotenv, "load_dotenv", load_env_file)
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        warnings = [str(call.args[0]) for call in harness.sm.LogWarningMsg.call_args_list]
        (announcement,) = [w for w in warnings if "Test-only overrides are active" in w]
        assert f"{index_var}={index_url}" in announcement

    def test_nothing_is_announced_without_a_test_only_override(self, harness: _LoopHarness) -> None:
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        warnings = [str(call.args[0]) for call in harness.sm.LogWarningMsg.call_args_list]
        assert not any("Test-only overrides" in w for w in warnings)


class TestRunServiceLoopStop:
    """The loop sees the SCM's stop at once, not when `poll` next times out.

    `poll` waits up to a second for work. Without a wake-up, the loop would see a stop up to a
    second late, and the uploader would go on starting parts and files until then.
    """

    @staticmethod
    def _run_loop_in_a_poll_that_only_a_wake_ends(
        harness: _LoopHarness, stop_event: threading.Event, system_shutdown: threading.Event
    ) -> tuple[threading.Thread, list[Any], list[BaseException]]:
        from data_hub_watcher import runtime

        supervisors: list[Any] = []
        real_poll = runtime.WatcherSupervisor.poll

        def long_poll(self_: Any, timeout: float = 1.0) -> bool:
            supervisors.append(self_)
            # Far longer than the test waits: only a wake-up can end this poll in time.
            return real_poll(self_, timeout=60.0)

        harness.monkeypatch.setattr(runtime.WatcherSupervisor, "poll", long_poll)
        errors: list[BaseException] = []

        def run() -> None:
            try:
                harness.svc._run_service_loop(stop_event, harness.sm, system_shutdown)
            except BaseException as exc:
                errors.append(exc)

        thread = threading.Thread(target=run, daemon=True, name="test-service-loop")
        thread.start()
        deadline = time.monotonic() + 10
        while not supervisors and time.monotonic() < deadline:
            time.sleep(0.01)
        assert supervisors, "the loop never reached its poll"
        return thread, supervisors, errors

    def test_setting_the_stop_event_wakes_the_poll(self, harness: _LoopHarness) -> None:
        stop_event = threading.Event()
        thread, supervisors, errors = self._run_loop_in_a_poll_that_only_a_wake_ends(
            harness, stop_event, threading.Event()
        )
        try:
            stop_event.set()
            thread.join(5)
            assert not thread.is_alive(), "the loop stayed in its poll after the stop was set"
        finally:
            # Frees the loop if the test failed, so it doesn't wait out its 60 s poll.
            stop_event.set()
            for supervisor in supervisors:
                supervisor.wake()
            thread.join(5)

        assert errors == []
        assert len(harness.stop_calls) == 1
        assert harness.stop_calls[0][1] == "Service stopped"
        assert harness.stop_system_shutdown == [False]

    def test_a_preshutdown_is_still_read_by_the_woken_loop(self, harness: _LoopHarness) -> None:
        # The service class sets the shutdown mark before the stop event, so the loop that the
        # stop event wakes reads it.
        stop_event = threading.Event()
        system_shutdown = threading.Event()
        thread, supervisors, errors = self._run_loop_in_a_poll_that_only_a_wake_ends(
            harness, stop_event, system_shutdown
        )
        try:
            system_shutdown.set()
            stop_event.set()
            thread.join(5)
            assert not thread.is_alive(), "the loop stayed in its poll after the stop was set"
        finally:
            stop_event.set()
            for supervisor in supervisors:
                supervisor.wake()
            thread.join(5)

        assert errors == []
        assert harness.stop_system_shutdown == [True]
        assert harness.stop_calls[0][1] == "Service stopped: Windows is shutting down"


class TestRunServiceLoopFailures:
    def test_registry_read_failure_exits_with_error_log(self, harness: _LoopHarness) -> None:
        def boom() -> tuple[Path, Path]:
            raise OSError("registry key missing")

        harness.monkeypatch.setattr(harness.svc, "_read_paths_from_registry", boom)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        msg = harness.sm.LogErrorMsg.call_args.args[0]
        assert "registry" in msg.lower()
        assert "service install" in msg
        # No runtime should have been built.
        assert harness.start_calls == []

    def test_api_unreachable_at_startup_exits(self, harness: _LoopHarness) -> None:
        # This is the boot-before-network failure mode that the
        # SERVICE_CONFIG_FAILURE_ACTIONS_FLAG exists to recover from.
        harness.client.get_instrument.side_effect = ApiError("connection refused", status_code=0)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        assert "API" in harness.sm.LogErrorMsg.call_args.args[0]
        assert harness.start_calls == []

    def test_pending_instrument_exits(self, harness: _LoopHarness) -> None:
        harness.client.get_instrument.return_value = _make_instrument_detail("pending")

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        assert "pending" in harness.sm.LogErrorMsg.call_args.args[0]
        assert harness.start_calls == []

    def test_missing_watcher_id_exits_after_status_check(self, harness: _LoopHarness) -> None:
        # Rebuild config without a watcher_id. The startup must reach
        # the explicit guard (not crash inside build_runtime's assert)
        # so operators get a clear log line.
        from data_hub_watcher import config_io

        extra = harness.tmp_path / "extra"
        extra.mkdir()
        cfg = _make_config(extra, watcher_id=None).connection()
        harness.monkeypatch.setattr(config_io, "load_config", lambda _p: cfg)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        assert "watcher_id" in harness.sm.LogErrorMsg.call_args.args[0]
        assert harness.start_calls == []

    def test_a_config_that_is_malformed_is_logged_once_and_exits(
        self, harness: _LoopHarness
    ) -> None:
        # ``load_config`` raises ClickException for a config that is missing, malformed or
        # invalid. It is logged like the other refusals, instead of escaping as an unhandled
        # exception: one line that names the file and how to check it, then the details.
        from data_hub_watcher import config_io

        def malformed(_path: Path) -> None:
            raise click.ClickException("Malformed YAML in config.yaml:\nunclosed bracket")

        harness.monkeypatch.setattr(config_io, "load_config", malformed)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        lines = harness.sm.LogErrorMsg.call_args.args[0].splitlines()
        assert "Cannot load config" in lines[0]
        # The hint names the service's own config file: a bare `config validate` would check
        # the one in the profile of whoever runs it.
        assert f'data-hub-watcher --config "{harness.config_path}" config validate' in lines[0]
        assert lines[1:] == ["Malformed YAML in config.yaml:", "unclosed bracket"]
        assert harness.start_calls == []

    def test_a_config_that_cannot_be_checked_is_logged_once_and_exits(
        self, harness: _LoopHarness
    ) -> None:
        # ``load_config`` turns a read error into a ClickException. The OSError it lets through
        # is ``Path.exists()`` failing, for a network share that can't be reached, say. It is
        # logged the same way.
        from data_hub_watcher import config_io

        def unreachable(_path: Path) -> None:
            raise PermissionError(13, "Permission denied")

        harness.monkeypatch.setattr(config_io, "load_config", unreachable)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        msg = harness.sm.LogErrorMsg.call_args.args[0]
        assert "Cannot load config" in msg
        assert "Permission denied" in msg
        assert harness.start_calls == []

    def test_a_utf16_config_is_logged_once_and_exits(self, harness: _LoopHarness) -> None:
        # What `>` and `Out-File` write in Windows PowerShell 5.1. This keeps the real
        # ``load_config`` (the harness replaces it), because the failure is in its read.
        from data_hub_watcher import config_io

        harness.monkeypatch.setattr(config_io, "load_config", real_load_config)
        harness.config_path.write_bytes("version: 1\n".encode("utf-16"))

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        lines = harness.sm.LogErrorMsg.call_args.args[0].splitlines()
        assert "Cannot load config" in lines[0]
        assert f'--config "{harness.config_path}" config validate' in lines[0]
        assert "UTF-8" in " ".join(lines[1:])
        assert harness.start_calls == []

    def test_an_unexpected_error_loading_the_config_is_logged_with_its_traceback(
        self, harness: _LoopHarness
    ) -> None:
        # Whatever else goes wrong in the load must not escape ``SvcRun`` either. It is a bug,
        # so the traceback goes in the same log entry.
        from data_hub_watcher import config_io

        def broken(_path: Path) -> None:
            raise RuntimeError("something nobody expected")

        harness.monkeypatch.setattr(config_io, "load_config", broken)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        msg = harness.sm.LogErrorMsg.call_args.args[0]
        assert "Cannot load config" in msg
        assert "RuntimeError: something nobody expected" in msg
        assert "Traceback (most recent call last)" in msg
        assert harness.start_calls == []

    @pytest.mark.parametrize(
        ("which", "raw"),
        [
            ("registered", "A=1\r\n".encode("utf-16")),
            # `>>` in Windows PowerShell 5.1 onto a file that is UTF-8: no byte order mark, and
            # a null byte after each character.
            ("registered", b"# Data Hub\n" + "A=1\r\n".encode("utf-16-le")),
            ("base", "A=1\r\n".encode("utf-16")),
        ],
        ids=["utf16-file", "utf16-appended", "base-file"],
    )
    def test_an_env_file_that_is_not_utf8_is_logged_once_and_exits(
        self, harness: _LoopHarness, which: str, raw: bytes
    ) -> None:
        # python-dotenv raises ValueError for it (a decode error, or "embedded null byte"),
        # and the real ``load_dotenv`` is what raises here: the harness replaces it.
        import dotenv

        from data_hub_watcher import constants

        harness.monkeypatch.setattr(dotenv, "load_dotenv", dotenv.main.load_dotenv)
        bad = harness.env_path
        if which == "base":
            # The registered file stays the harness's empty one, so only the base one is at fault.
            bad = harness.tmp_path / ".env.base"
            harness.monkeypatch.setattr(constants, "env_file_path", lambda environment=None: bad)
        bad.write_bytes(raw)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        msg = harness.sm.LogErrorMsg.call_args.args[0]
        assert "Cannot load env file" in msg
        assert str(bad) in msg
        assert "UTF-8" in msg
        assert harness.start_calls == []

    def test_an_env_file_that_cannot_be_read_is_logged_once_and_exits(
        self, harness: _LoopHarness
    ) -> None:
        import dotenv

        def denied(*_args: Any, **_kwargs: Any) -> None:
            raise PermissionError(13, "Permission denied")

        harness.monkeypatch.setattr(dotenv, "load_dotenv", denied)

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        msg = harness.sm.LogErrorMsg.call_args.args[0]
        assert "Cannot read env file" in msg
        assert "Permission denied" in msg
        assert harness.start_calls == []


class TestRunServiceLoopUpgradeRestart:
    """The in-process auto-updater asks the runtime to exit non-zero on
    success so the SCM's failure-actions config restarts the service
    into the new wheel. Lock that contract in here."""

    def test_upgrade_restart_event_causes_systemexit_one(self, harness: _LoopHarness) -> None:
        # Simulate the heartbeat-thread Updater finishing a successful
        # upgrade by pre-setting both events. The loop should bail out
        # of the wait, run stop_runtime, then raise SystemExit(1) so the
        # SCM treats this as a failure and applies its restart policy.
        harness.runtime.shutdown_event.set()
        harness.runtime.upgrade_restart_event.set()
        stop_event = threading.Event()  # NOT pre-set

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(stop_event, harness.sm)

        assert excinfo.value.code == 1
        # Cleanup must still run before the non-zero exit so the heartbeat
        # thread, file monitor, etc. have a chance to flush their state.
        assert len(harness.stop_calls) == 1
        # The WATCHER_STOPPED event must distinguish an upgrade restart
        # from a normal stop, otherwise the dashboard can't correlate it
        # with the preceding update_started event. The message is
        # produced by `classify_shutdown` and shared with the CLI watch
        # path so the two entrypoints can't drift.
        assert harness.stop_calls[0][1] == "Service restarting for auto-update"
        # And the final heartbeat says the same to the server, which then keeps the
        # instrument's requested uploads queued for the restarted service.
        assert harness.stop_reason == ["auto_update"]
        # And the operator-facing log line must distinguish this from a
        # normal stop so the Windows event log shows what happened.
        log_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert any("upgraded" in m.lower() for m in log_messages)

    def test_a_system_shutdown_wins_over_a_pending_upgrade_restart(
        self, harness: _LoopHarness
    ) -> None:
        # The PC is going down, so nothing restarts the process: the stop must not claim a
        # restart, and the service must not exit with the failure code that asks the SCM
        # for one. The next boot loads the upgraded watcher anyway.
        harness.runtime.shutdown_event.set()
        harness.runtime.upgrade_restart_event.set()
        stop_event = threading.Event()
        stop_event.set()
        system_shutdown = threading.Event()
        system_shutdown.set()

        harness.svc._run_service_loop(stop_event, harness.sm, system_shutdown)

        assert [message for _rt, message in harness.stop_calls] == [
            "Service stopped: Windows is shutting down"
        ]
        assert harness.stop_system_shutdown == [True]
        assert harness.stop_reason == ["system_shutdown"]
        log_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert not any("upgraded" in m.lower() for m in log_messages)


def _watcher_deregistered() -> ApiError:
    return ApiError(
        "Watcher 'w-test' was deregistered",
        status_code=404,
        detail=ApiErrorDetail(
            code="WATCHER_DEREGISTERED", message="Watcher 'w-test' was deregistered"
        ),
    )


def _watcher_not_found() -> ApiError:
    return ApiError(
        "Watcher 'w-test' not found",
        status_code=404,
        detail=ApiErrorDetail(code="NOT_FOUND", message="Watcher 'w-test' not found"),
    )


class TestRunServiceLoopDeregistered:
    """A service whose watcher was deregistered on Data Hub stops, and stays stopped.

    The SCM's recovery actions restart a service that exits with a failure, so the service
    returns normally, which exits 0. The start-up refusal is the other way round: it exits 1,
    like the other refusals, and not with the CLI's code 3, so the SCM tries again (twice, when
    its failure count is 0), which covers a brief server problem. Only the server's
    "deregistered" reply counts: a plain `NOT_FOUND` lets the service start.
    """

    def test_a_deregistered_watcher_stops_and_returns_normally(self, harness: _LoopHarness) -> None:
        # The heartbeat thread, after three deregistered replies, sets both events. The runtime
        # shares the supervisor's `deregistered_event`, so it is set once the runtime exists.
        harness.runtime.shutdown_event.set()
        harness.on_build = lambda _handoff: harness.runtime.deregistered_event.set()
        stop_event = threading.Event()  # NOT pre-set: the stop does not come from the SCM

        # No SystemExit: a failure exit would make the SCM start the service again.
        harness.svc._run_service_loop(stop_event, harness.sm)

        assert [message for _rt, message in harness.stop_calls] == [
            "Service stopped: its registration was deleted on Data Hub"
        ]
        # The supervisor tells the stop not to send the event or the final heartbeat.
        assert harness.stop_deregistered == [True]
        log_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert any(
            "registration was deleted" in m and "will not restart" in m for m in log_messages
        )

    def test_a_deregistered_watcher_is_not_marked_as_an_update_restart(
        self, harness: _LoopHarness
    ) -> None:
        # An update that was waiting to restart the service loses to the deregistration:
        # the exit code of a restart would have the SCM start it again.
        harness.runtime.shutdown_event.set()
        harness.runtime.upgrade_restart_event.set()
        harness.on_build = lambda _handoff: harness.runtime.deregistered_event.set()

        harness.svc._run_service_loop(threading.Event(), harness.sm)

        assert harness.stop_reason == [None]
        log_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert not any("upgraded" in m.lower() for m in log_messages)

    def test_a_service_that_is_not_deregistered_still_stops_with_the_event_and_heartbeat(
        self, harness: _LoopHarness
    ) -> None:
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        assert harness.stop_deregistered == [False]

    def test_starting_a_deregistered_service_is_refused_with_the_init_message(
        self, harness: _LoopHarness
    ) -> None:
        harness.client.get_watcher.side_effect = _watcher_deregistered()
        # Already stopped, so that a service that does not refuse ends the test instead of
        # running until the test is killed.
        stop_event = threading.Event()
        stop_event.set()

        with pytest.raises(SystemExit) as excinfo:
            harness.svc._run_service_loop(stop_event, harness.sm)

        # Exit 1, like the other start-up refusals: a failure, so the SCM tries again. (The
        # CLI exits with code 3 for the same refusal, but the SCM only tells 0 from a failure,
        # and the service keeps the 1 that its other refusals use.)
        assert excinfo.value.code == 1
        harness.sm.LogErrorMsg.assert_called_once()
        message = harness.sm.LogErrorMsg.call_args.args[0]
        assert DEREGISTERED_MESSAGE in message
        assert "data-hub-watcher init" in message
        # Nothing was synced or started.
        assert harness.start_calls == []
        harness.client.get_config_checksum.assert_not_called()
        harness.client.push_config.assert_not_called()

    def test_the_check_comes_after_the_instrument_and_before_the_settings_check(
        self, harness: _LoopHarness
    ) -> None:
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        calls = [c[0] for c in harness.client.method_calls]
        assert calls.index("get_instrument") < calls.index("get_watcher")
        assert calls.index("get_watcher") < calls.index("get_latest_config_revision")
        harness.client.get_watcher.assert_called_once_with("w-test")

    @pytest.mark.parametrize(
        "error",
        [
            _watcher_not_found(),
            ApiError("<html>404 Not Found</html>", status_code=404),
            ApiError("bad gateway", status_code=502),
            ApiError("connection refused", status_code=0),
            ValueError("a reply the client could not read"),
        ],
        ids=["plain-not-found", "html-404", "5xx", "network", "unreadable-reply"],
    )
    def test_any_other_failure_of_the_check_lets_the_service_start(
        self, harness: _LoopHarness, error: Exception
    ) -> None:
        harness.client.get_watcher.side_effect = error
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        assert len(harness.start_calls) == 1
        assert len(harness.stop_calls) == 1
        assert harness.stop_deregistered == [False]
        # The failed check is a warning, not the refusal.
        errors = [c.args[0] for c in harness.sm.LogErrorMsg.call_args_list]
        assert not any(DEREGISTERED_MESSAGE in m for m in errors)


class TestRunServiceLoopStopReason:
    """The final `stopped` heartbeat's `status_reason` for a stop that isn't a shutdown."""

    def test_a_stop_while_an_upgrade_is_handed_to_the_worker_is_an_update_stop(
        self, harness: _LoopHarness
    ) -> None:
        # The Windows upgrade worker stops the service from outside, with `Stop-Service`:
        # an ordinary stop for the service loop, which then exits with code 0. The
        # updater's memory of the hand-off is what tells it from an operator's stop.
        harness.on_build = lambda handoff: handoff.record("9.9.9")
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        # The stop message keeps its ordinary wording.
        assert [message for _rt, message in harness.stop_calls] == ["Service stopped"]
        assert harness.stop_system_shutdown == [False]
        assert harness.stop_reason == ["auto_update"]

    def test_an_ordinary_stop_sends_no_reason(self, harness: _LoopHarness) -> None:
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        assert harness.stop_reason == [None]


class TestRunServiceLoopSettingsMigration:
    """A service whose config.yaml a watcher before 1.5.0 wrote moves the settings out once."""

    def test_a_failed_push_is_a_warning_not_a_fatal(self, harness: _LoopHarness) -> None:
        # The push is only for the history of the settings: the service still comes up,
        # runs the settings from the file, and reports the failure centrally.
        harness.seed_settings = False
        harness.write_legacy_config()
        harness.client.get_config_checksum.side_effect = ApiError("transient 500", status_code=500)
        harness.client.list_config_revisions.side_effect = ApiError("down", status_code=503)

        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)

        assert len(harness.start_calls) == 1
        harness.sm.LogErrorMsg.assert_not_called()
        kinds = [c.args[0] for c in harness.runtime.reporter.report_error.call_args_list]
        assert "config_sync_failed" in kinds
        # The settings are stored on the PC, so the file no longer holds them.
        assert "watch_directory" not in harness.config_path.read_text()
        db = StateDB(harness.config_path.parent / "watcher-staging.db")
        try:
            record = db.applied_config()
        finally:
            db.close()
        assert record is not None
        assert record.revision is None
        assert record.settings == settings_dict(harness.cfg.instrument)

    def test_recorded_settings_are_not_pushed(self, harness: _LoopHarness) -> None:
        # A watcher that has run 1.5.0 has its settings in Data Hub, so no reboot pushes
        # them again.
        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)

        harness.client.get_config_checksum.assert_not_called()
        harness.client.push_config.assert_not_called()
        harness.client.create_pc_config_revision.assert_not_called()
        assert len(harness.start_calls) == 1


class TestRunServiceLoopLogging:
    """The service path must wire up file + Event-Log logging before doing anything else.

    Without this, any failure between ``SvcDoRun`` being invoked and
    the first explicit ``logger.error`` call would be invisible —
    which is the original "service crashes immediately, no logs"
    bug the logging gaps closure is fixing. These tests lock in:

      1. ``setup_file_logging`` is called before any other work, so
         a registry-read failure on the very next line still produces
         a record on disk.
      2. The converted ``logger.error(...)`` calls in
         ``_run_service_loop`` are routed back to ``sm.LogErrorMsg``
         via the attached ``_ServiceManagerHandler``, preserving the
         operator-visible Windows event log behavior.
      3. Only the service's own INFO lines and warnings and errors
         reach the Event Log; the INFO lines of other modules stay in
         ``watcher.log``.
    """

    def test_setup_file_logging_runs_before_registry_read(
        self,
        harness: _LoopHarness,
    ) -> None:
        # Record the call order: file-logging setup must precede the
        # registry read so a failure inside the read is still
        # captured on disk.
        order: list[str] = []

        from data_hub_watcher import logging_setup

        def _record_setup() -> Path:
            order.append("setup_file_logging")
            return harness.tmp_path / "watcher.log"

        def _record_registry_read() -> tuple[Path, Path]:
            order.append("read_paths_from_registry")
            return harness.config_path, harness.env_path

        harness.monkeypatch.setattr(logging_setup, "setup_file_logging", _record_setup)
        harness.monkeypatch.setattr(harness.svc, "_read_paths_from_registry", _record_registry_read)

        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)

        assert order[0] == "setup_file_logging"
        assert "read_paths_from_registry" in order
        assert order.index("setup_file_logging") < order.index("read_paths_from_registry")

    def test_logger_error_reaches_log_error_msg_via_handler(
        self,
        harness: _LoopHarness,
    ) -> None:
        # Smoke-test the wiring: the registry-read failure path uses
        # ``logger.error(...)`` now, but historically the test
        # ``test_registry_read_failure_exits_with_error_log`` asserted
        # against ``sm.LogErrorMsg`` directly. Confirm the handler
        # has been attached and is forwarding so the same operator
        # contract holds (registry/install language in the event log
        # entry) regardless of the stdlib-logging refactor.
        def boom() -> tuple[Path, Path]:
            raise OSError("registry key missing")

        harness.monkeypatch.setattr(harness.svc, "_read_paths_from_registry", boom)

        with pytest.raises(SystemExit):
            harness.svc._run_service_loop(threading.Event(), harness.sm)

        # The Event-Log handler formats records with
        # ``EVENT_LOG_FORMAT`` (``<logger>: <message>``) — asctime and
        # the bracketed level prefix are intentionally dropped because
        # the Windows Event Log already records ``TimeCreated`` and
        # ``LevelDisplayName`` per entry. Substring checks remain the
        # right assertion shape because operator-facing wording must
        # not silently drift on a refactor.
        harness.sm.LogErrorMsg.assert_called_once()
        forwarded = harness.sm.LogErrorMsg.call_args.args[0]
        assert "registry" in forwarded.lower()
        assert "service install" in forwarded

    def test_startup_emits_pid_and_log_path_info_message(
        self,
        harness: _LoopHarness,
    ) -> None:
        # On a healthy host the very first thing visible in the event
        # log should be a service-starting line that includes the
        # PID and the resolved log path. Lab operators use this to
        # confirm which python.exe instance is currently running and
        # to copy-paste the log path into a remote-support session.
        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)

        info_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert any(
            "starting" in m.lower() and "pid=" in m.lower() and "log=" in m.lower()
            for m in info_messages
        )

    def test_info_lines_from_other_modules_stay_out_of_the_event_log(
        self,
        harness: _LoopHarness,
    ) -> None:
        # Every uploaded file logs several INFO lines from other
        # modules (``monitor``, ``uploader``); they belong in
        # ``watcher.log``, and a run of thousands of files must not
        # flood the Application log. Warnings and errors from those
        # modules, and the service's own lifecycle lines, still go there.
        stop_event = threading.Event()
        stop_event.set()
        harness.svc._run_service_loop(stop_event, harness.sm)
        harness.sm.reset_mock()

        monitor_logger = logging.getLogger("data_hub_watcher.monitor")
        monitor_logger.info("File stable: a.csv")
        monitor_logger.warning("Upload is slow: a.csv")

        harness.sm.LogInfoMsg.assert_not_called()
        harness.sm.LogWarningMsg.assert_called_once()
        assert "Upload is slow" in harness.sm.LogWarningMsg.call_args.args[0]

    def test_a_log_level_set_in_the_registered_env_file_is_applied(
        self,
        harness: _LoopHarness,
    ) -> None:
        # The service sets up logging before it loads its env file, so a level set in that file
        # has to be applied after the load. The fake load_dotenv sets the variable on the override
        # load, which is the one for the registered file.
        def load_env_file(*args: Any, **kwargs: Any) -> None:
            harness.dotenv_calls.append((args, kwargs))
            if kwargs.get("override"):
                harness.monkeypatch.setenv("DATA_HUB_WATCHER_LOG_LEVEL", "DEBUG")

        import dotenv

        harness.monkeypatch.setattr(dotenv, "load_dotenv", load_env_file)
        stop_event = threading.Event()
        stop_event.set()

        harness.svc._run_service_loop(stop_event, harness.sm)

        assert len(harness.start_calls) == 1
        assert logging.getLogger().level == logging.DEBUG
        assert harness.svc.logger.isEnabledFor(logging.DEBUG)

        # DEBUG and INFO lines from another module now reach the logger, and they still stay out
        # of the Event Log, as INFO lines do.
        harness.sm.reset_mock()
        monitor_logger = logging.getLogger("data_hub_watcher.monitor")
        assert monitor_logger.isEnabledFor(logging.DEBUG)
        monitor_logger.debug("Polling: a.csv")
        monitor_logger.info("File stable: a.csv")

        harness.sm.LogInfoMsg.assert_not_called()
        harness.sm.LogWarningMsg.assert_not_called()

    @pytest.mark.parametrize("level", ["WARNING", "ERROR"])
    @pytest.mark.parametrize("source", ["env file", "process environment"])
    def test_the_service_keeps_its_own_lifecycle_lines_when_the_level_is_raised(
        self, harness: _LoopHarness, level: str, source: str
    ) -> None:
        # A level above INFO quiets the other modules. The service's own lines ("starting", "is
        # running", "stopped") are the ones an operator and the end-to-end suite look for, so
        # they stay in watcher.log and the Event Log. This uses the real file handler.
        from data_hub_watcher import logging_setup

        log_dir = harness.tmp_path / "logs"
        harness.monkeypatch.setattr(logging_setup, "WATCHER_LOG_DIR", log_dir)
        harness.monkeypatch.setattr(
            logging_setup, "setup_file_logging", harness.real_setup_file_logging
        )
        if source == "process environment":
            harness.monkeypatch.setenv("DATA_HUB_WATCHER_LOG_LEVEL", level)
        else:

            def load_env_file(*args: Any, **kwargs: Any) -> None:
                harness.dotenv_calls.append((args, kwargs))
                if kwargs.get("override"):
                    harness.monkeypatch.setenv("DATA_HUB_WATCHER_LOG_LEVEL", level)

            import dotenv

            harness.monkeypatch.setattr(dotenv, "load_dotenv", load_env_file)
        stop_event = threading.Event()
        harness.stop_after_it_is_running(stop_event)

        harness.svc._run_service_loop(stop_event, harness.sm)
        # Another module logs after the service has started, as the watcher does for each file.
        monitor_logger = logging.getLogger("data_hub_watcher.monitor")
        monitor_logger.info("File stable: a.csv")
        monitor_logger.error("Upload failed: a.csv")

        assert logging.getLogger().level == getattr(logging, level)
        watcher_log = (log_dir / logging_setup.LOG_FILENAME).read_text(encoding="utf-8")
        assert "starting" in watcher_log
        assert "is running" in watcher_log
        assert "stopped" in watcher_log
        assert "File stable" not in watcher_log
        assert "Upload failed" in watcher_log
        info_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert any("starting" in m for m in info_messages)
        assert any("is running" in m for m in info_messages)
        assert any(m.endswith("stopped") for m in info_messages)
        assert not any("File stable" in m for m in info_messages)
        harness.sm.LogErrorMsg.assert_called_once()
        assert "Upload failed" in harness.sm.LogErrorMsg.call_args.args[0]

    def test_service_lifecycle_lines_reach_the_event_log(
        self,
        harness: _LoopHarness,
    ) -> None:
        # The end-to-end suite waits for "is running" in the Application
        # log, so the service's own logger has to stay exempt from the
        # limit on INFO lines. Its name is ``__main__`` when the SCM runs
        # the file, so the exemption follows ``logger.name``.
        stop_event = threading.Event()
        harness.stop_after_it_is_running(stop_event)
        harness.svc._run_service_loop(stop_event, harness.sm)

        info_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert any("is running" in m for m in info_messages)
        assert any(m.endswith("stopped") for m in info_messages)


class _FakeServiceFramework:
    """A trimmed copy of the parts of pywin32's ``win32serviceutil.ServiceFramework`` that
    decide which controls a service accepts and how a control reaches it, taken from pywin32
    311 (the version in ``uv.lock``): ``GetAcceptedControls``, ``ReportServiceStatus``,
    ``ServiceCtrlHandlerEx``, ``SvcOtherEx`` and ``SvcOther``.

    The real class only imports on Windows, and what the service class gets right or wrong
    is what pywin32 does with its methods: it accepts stop for a class that has a
    ``SvcStop`` and shutdown for one that has a ``SvcShutdown``, never preshutdown, which
    reaches the class as an unknown control through ``SvcOtherEx``. This copy keeps those
    rules and drops what the service doesn't use: pause and continue, interrogate, and
    ``SvcOther``'s ``print``. It has no ``SvcStop`` or ``SvcShutdown`` of its own, as in
    pywin32, and it records what the service reports to the SCM instead of sending it.
    """

    def __init__(self, args: list[str]) -> None:
        self.reported: list[tuple[int, int, int]] = []  # (state, accepted controls, wait hint)

    def GetAcceptedControls(self) -> int:
        ws = sys.modules["win32service"]
        accepted = 0
        if hasattr(self, "SvcStop"):
            accepted |= ws.SERVICE_ACCEPT_STOP
        if hasattr(self, "SvcShutdown"):
            accepted |= ws.SERVICE_ACCEPT_SHUTDOWN
        return accepted

    def ReportServiceStatus(
        self, serviceStatus: int, waitHint: int = 5000, win32ExitCode: int = 0, svcExitCode: int = 0
    ) -> None:
        self.reported.append((serviceStatus, self.GetAcceptedControls(), waitHint))

    def SvcOtherEx(self, control: int, event_type: int, data: Any) -> None:
        return self.SvcOther(control)

    def SvcOther(self, control: int) -> None:
        return None

    def ServiceCtrlHandlerEx(self, control: int, event_type: int, data: Any) -> None:
        ws = sys.modules["win32service"]
        if control == ws.SERVICE_CONTROL_STOP:
            return self.SvcStop()  # ty: ignore[missing-attribute]
        if control == ws.SERVICE_CONTROL_SHUTDOWN:
            return self.SvcShutdown()  # ty: ignore[missing-attribute]
        return self.SvcOtherEx(control, event_type, data)


@pytest.fixture
def service_class(service_module: ModuleType, monkeypatch: pytest.MonkeyPatch) -> type:
    """The ``DataHubWatcherService`` class, built as on Windows over the framework fake."""
    sys.modules["win32serviceutil"].ServiceFramework = _FakeServiceFramework  # ty: ignore[missing-attribute]
    with monkeypatch.context() as patch:
        patch.setattr(sys, "platform", "win32")
        built = service_module._create_service_class()
    assert built is not None
    return built


class TestServiceClass:
    """What the service class tells the SCM it accepts, and what it does with each control."""

    def test_the_service_accepts_a_stop_and_the_preshutdown_of_the_system(
        self, service_class: type
    ) -> None:
        # A service that accepts neither is listed by `sc queryex` as IGNORES_SHUTDOWN, and a
        # restart kills its process with no `stopped` heartbeat and no `watcher_stopped` event.
        ws = sys.modules["win32service"]
        accepted = service_class(["DataHubWatcher"]).GetAcceptedControls()

        assert accepted & ws.SERVICE_ACCEPT_STOP
        assert accepted & ws.SERVICE_ACCEPT_PRESHUTDOWN
        # Windows sends preshutdown before any shutdown control, and a service that has
        # stopped on it is not sent the shutdown control, so the service doesn't ask for it.
        assert not accepted & ws.SERVICE_ACCEPT_SHUTDOWN

    def test_preshutdown_reaches_the_service_through_pywins_unknown_control_route(
        self, service_class: type
    ) -> None:
        # pywin32 311 has no preshutdown route of its own: ServiceCtrlHandlerEx sends the
        # control to SvcOtherEx, which the service class overrides.
        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])
        assert not svc._stop_event.is_set()

        svc.ServiceCtrlHandlerEx(ws.SERVICE_CONTROL_PRESHUTDOWN, 0, None)

        assert svc._stop_event.is_set()
        assert svc._system_shutdown.is_set()

    @pytest.mark.parametrize(
        ("control_name", "is_system_shutdown"),
        [("SERVICE_CONTROL_STOP", False), ("SERVICE_CONTROL_PRESHUTDOWN", True)],
    )
    def test_a_stop_and_a_preshutdown_both_report_a_stop_in_progress(
        self, service_class: type, control_name: str, is_system_shutdown: bool
    ) -> None:
        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])

        svc.ServiceCtrlHandlerEx(getattr(ws, control_name), 0, None)

        assert svc._stop_event.is_set()
        # Only a preshutdown says Windows is shutting down: the final heartbeat of a
        # `service stop` must not, or the server would keep requested uploads queued.
        assert svc._system_shutdown.is_set() is is_system_shutdown
        state, accepted, _wait_hint = svc.reported[-1]
        assert state == ws.SERVICE_STOP_PENDING
        assert accepted & ws.SERVICE_ACCEPT_PRESHUTDOWN

    def test_a_stop_asks_the_scm_to_wait_for_a_stop_that_can_take_25_seconds(
        self, service_class: type
    ) -> None:
        # pywin32 reports 5 s unless told otherwise, and a stop is limited to 25 s plus the
        # up to 1 s the service loop takes to notice it.
        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])

        svc.ServiceCtrlHandlerEx(ws.SERVICE_CONTROL_STOP, 0, None)

        _state, _accepted, wait_hint = svc.reported[-1]
        assert wait_hint == 30_000
        assert wait_hint / 1000 > STOP_BUDGET_SECONDS + 1

    def test_a_preshutdown_keeps_pywins_wait_hint(self, service_class: type) -> None:
        # Windows waits for the preshutdown timeout whatever the hint says, and this stop is
        # limited to 7 s, so it has no use for the longer hint.
        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])

        svc.ServiceCtrlHandlerEx(ws.SERVICE_CONTROL_PRESHUTDOWN, 0, None)

        _state, _accepted, wait_hint = svc.reported[-1]
        assert wait_hint == 5000

    def test_a_control_the_service_does_not_handle_changes_nothing(
        self, service_class: type
    ) -> None:
        svc = service_class(["DataHubWatcher"])

        # 130 is in the range of user-defined controls. It goes to pywin32's SvcOtherEx.
        svc.ServiceCtrlHandlerEx(130, 0, None)

        assert not svc._stop_event.is_set()
        assert not svc._system_shutdown.is_set()
        assert svc.reported == []

    def _run_until_stopped_by(
        self, service_class: type, harness: _LoopHarness, control: str
    ) -> Any:
        """Start the service's runtime, send *control*, and wait for the service to stop."""
        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])
        runner = threading.Thread(target=svc.SvcDoRun, daemon=True)
        runner.start()
        try:
            deadline = time.monotonic() + 10
            while not harness.start_calls and time.monotonic() < deadline:
                time.sleep(0.01)
            assert harness.start_calls, "the service never started its runtime"
            assert harness.stop_calls == []

            svc.ServiceCtrlHandlerEx(getattr(ws, control), 0, None)
            runner.join(timeout=10)
            stopped = not runner.is_alive()
        finally:
            # Let a service that didn't stop end, so the test run can exit.
            svc._stop_event.set()
            runner.join(timeout=10)

        assert stopped, f"the service kept running after {control}"
        return svc

    def test_a_system_shutdown_stops_the_runtime_and_marks_the_final_heartbeat(
        self, service_class: type, harness: _LoopHarness
    ) -> None:
        sm = sys.modules["servicemanager"]

        self._run_until_stopped_by(service_class, harness, "SERVICE_CONTROL_PRESHUTDOWN")

        # The stop is the one `service stop` runs, with a message that tells a restart of the
        # PC apart, and with the mark that keeps requested uploads queued across the restart.
        assert [message for _rt, message in harness.stop_calls] == [
            "Service stopped: Windows is shutting down"
        ]
        assert harness.stop_system_shutdown == [True]
        info_messages = [c.args[0] for c in sm.LogInfoMsg.call_args_list]
        assert any("Windows is shutting down" in m for m in info_messages)
        sm.LogErrorMsg.assert_not_called()

    def test_a_service_stop_keeps_the_ordinary_message_and_sends_no_mark(
        self, service_class: type, harness: _LoopHarness
    ) -> None:
        sm = sys.modules["servicemanager"]

        self._run_until_stopped_by(service_class, harness, "SERVICE_CONTROL_STOP")

        assert [message for _rt, message in harness.stop_calls] == ["Service stopped"]
        assert harness.stop_system_shutdown == [False]
        info_messages = [c.args[0] for c in sm.LogInfoMsg.call_args_list]
        assert not any("Windows is shutting down" in m for m in info_messages)
        sm.LogErrorMsg.assert_not_called()


class TestStopDuringStartUp:
    """A stop that reaches the service while it starts ends the start-up scan.

    `SvcStop` and the preshutdown control set the service's stop event from the SCM's thread.
    The service loop used to read that event only after the supervisor had started, which on a
    large folder is minutes after the scan began. A thread now hands the stop to the
    supervisor's `request_stop` from before `start`, and the scan reads that between entries.
    """

    FILE_COUNT = 40

    def test_the_stop_event_reaches_the_supervisor_while_its_start_is_still_running(
        self, harness: _LoopHarness
    ) -> None:
        from data_hub_watcher import runtime

        stop_event = threading.Event()
        scanning = threading.Event()
        scan_ended = threading.Event()
        should_stop_when_asked: list[bool] = []

        def long_scan(rt: Any, started_message: str = "", **kwargs: Any) -> None:
            # What the file monitor's scan does between entries.
            harness.start_calls.append((rt, started_message))
            should_stop = kwargs["should_stop"]
            scanning.set()
            deadline = time.monotonic() + 20
            while not should_stop() and time.monotonic() < deadline:
                time.sleep(0.01)
            should_stop_when_asked.append(should_stop())
            scan_ended.set()

        harness.monkeypatch.setattr(runtime, "start_runtime", long_scan)
        errors: list[BaseException] = []

        def run() -> None:
            try:
                harness.svc._run_service_loop(stop_event, harness.sm)
            except BaseException as exc:
                errors.append(exc)

        thread = threading.Thread(target=run, daemon=True, name="test-service-loop")
        thread.start()
        try:
            assert scanning.wait(10), "the service never reached its start-up scan"

            # What `SvcStop` does, from the SCM's thread, while the scan is running.
            stop_event.set()

            assert scan_ended.wait(5), "the stop never reached the scan"
            thread.join(5)
            assert not thread.is_alive()
        finally:
            stop_event.set()
            thread.join(5)

        assert errors == []
        assert should_stop_when_asked == [True]
        # The service then stops as it does for any other stop.
        assert len(harness.stop_calls) == 1
        assert harness.stop_calls[0][1] == "Service stopped"
        assert harness.stop_system_shutdown == [False]

    def test_a_stop_during_the_start_is_logged_as_that_and_not_as_running(
        self, harness: _LoopHarness, caplog: pytest.LogCaptureFixture
    ) -> None:
        # The stop was already there when `start` returned: it arrived during the start.
        stop_event = threading.Event()
        stop_event.set()

        with caplog.at_level(logging.INFO, logger="data_hub_watcher.service"):
            harness.svc._run_service_loop(stop_event, harness.sm)

        messages = [r.getMessage() for r in caplog.records]
        assert "Data Hub Watcher was asked to stop while it was starting" in messages
        # Neither line that says the watcher works, which the stop made untrue.
        assert not [m for m in messages if "is running" in m or "is waiting" in m]
        info_messages = [c.args[0] for c in harness.sm.LogInfoMsg.call_args_list]
        assert not any("is running" in m for m in info_messages)

    def test_a_stop_during_the_start_of_a_waiting_service_is_not_logged_as_waiting_either(
        self, harness: _LoopHarness, caplog: pytest.LogCaptureFixture
    ) -> None:
        missing = harness.tmp_path / "not-there"
        harness.cfg = harness.cfg.model_copy(
            update={
                "instrument": harness.cfg.instrument.model_copy(update={"watch_directory": missing})
            }
        )
        stop_event = threading.Event()
        stop_event.set()

        with caplog.at_level(logging.INFO, logger="data_hub_watcher.service"):
            harness.svc._run_service_loop(stop_event, harness.sm)

        messages = [r.getMessage() for r in caplog.records]
        assert "Data Hub Watcher was asked to stop while it was starting" in messages
        assert not [m for m in messages if "is running" in m or "is waiting" in m]

    def test_a_service_that_was_not_asked_to_stop_says_it_is_running(
        self, harness: _LoopHarness, caplog: pytest.LogCaptureFixture
    ) -> None:
        stop_event = threading.Event()
        harness.stop_after_it_is_running(stop_event)

        with caplog.at_level(logging.INFO, logger="data_hub_watcher.service"):
            harness.svc._run_service_loop(stop_event, harness.sm)

        messages = [r.getMessage() for r in caplog.records]
        assert "Data Hub Watcher is running" in messages
        assert not [m for m in messages if "asked to stop while" in m]

    def test_a_stop_control_ends_the_scan_of_a_real_runtime_and_the_service_stops_cleanly(
        self,
        service_class: type,
        harness: _LoopHarness,
        count_scan_entries: Callable[..., Any],
    ) -> None:
        from data_hub_watcher import runtime

        harness.monkeypatch.setattr(runtime, "build_runtime", _REAL_BUILD_RUNTIME)
        harness.monkeypatch.setattr(runtime, "start_runtime", _REAL_START_RUNTIME)
        harness.monkeypatch.setattr(runtime, "stop_runtime", _REAL_STOP_RUNTIME)
        watch_dir = harness.cfg.instrument.watch_directory
        for i in range(self.FILE_COUNT):
            (watch_dir / f"RUN{i:03}_a.csv").write_text("a,b\n1,2\n")

        ws = sys.modules["win32service"]
        svc = service_class(["DataHubWatcher"])
        reached = threading.Event()
        real_request_stop = runtime.WatcherSupervisor.request_stop

        def request_stop(self_: Any) -> None:
            real_request_stop(self_)
            reached.set()

        harness.monkeypatch.setattr(runtime.WatcherSupervisor, "request_stop", request_stop)

        def stop_from_the_scm() -> None:
            # The SCM calls `SvcStop` on its own thread. The scan goes on until the stop has
            # reached the supervisor, which is a thread hop away.
            threading.Thread(
                target=lambda: svc.ServiceCtrlHandlerEx(ws.SERVICE_CONTROL_STOP, 0, None)
            ).start()
            assert reached.wait(5), "the stop never reached the supervisor"

        scan = count_scan_entries(after=stop_from_the_scm, n=3)
        runner = threading.Thread(target=svc.SvcDoRun, daemon=True)
        runner.start()
        try:
            runner.join(15)
            assert not runner.is_alive(), "the service kept scanning after its stop"
        finally:
            svc._stop_event.set()
            runner.join(10)

        # The scan read the entry that came with the stop and no more of the 41.
        assert scan.entries_read == 3
        final = harness.client.send_heartbeat.call_args.args[1]
        assert final["status"] == "stopped"
        stopped = [
            call.args[0]
            for call in harness.reporter.queue_event.call_args_list
            if call.args[0].event_type == EventType.WATCHER_STOPPED
        ]
        assert [e.message for e in stopped] == ["Service stopped"]
        sys.modules["servicemanager"].LogErrorMsg.assert_not_called()


class TestBootstrapFailureLog:
    """Phase-A/B crashes (before the dispatcher hands off to ``SvcDoRun``)
    must still leave a trace on disk via ``service-bootstrap.log``. This is
    the only logging path that bypasses ``logging_setup`` because the
    failure mode it captures may include ``logging`` itself or
    ``pathlib`` being broken on the host."""

    def test_writes_traceback_to_bootstrap_log(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        from data_hub_watcher import constants

        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", tmp_path)
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", tmp_path)

        try:
            raise RuntimeError("simulated dispatcher failure")
        except RuntimeError as exc:
            service_module._write_bootstrap_failure(exc)

        bootstrap_log = tmp_path / "service-bootstrap.log"
        assert bootstrap_log.exists()
        contents = bootstrap_log.read_text(encoding="utf-8")
        assert "bootstrap failure" in contents
        assert "simulated dispatcher failure" in contents
        assert "RuntimeError" in contents

    def test_appends_subsequent_failures(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # The SCM retries the service on failure, so subsequent
        # bootstrap crashes must accumulate in the log rather than
        # truncate it — operators need the full history to triage a
        # restart loop.
        from data_hub_watcher import constants

        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", tmp_path)
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", tmp_path)

        for i in range(3):
            try:
                raise ValueError(f"attempt {i}")
            except ValueError as exc:
                service_module._write_bootstrap_failure(exc)

        contents = (tmp_path / "service-bootstrap.log").read_text(encoding="utf-8")
        assert "attempt 0" in contents
        assert "attempt 1" in contents
        assert "attempt 2" in contents

    def test_silent_when_log_write_fails(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # The bootstrap helper must NEVER raise — it runs in an
        # except block whose only job is to re-raise the original
        # exception. If we fail to write the log (out-of-disk, locked
        # file, perms) the operator still needs to see the original
        # SystemExit propagate to the SCM.
        from data_hub_watcher import constants

        # Point at a path that cannot be created (file-as-parent).
        bogus_parent = tmp_path / "blocker"
        bogus_parent.write_text("not a directory")
        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", bogus_parent / "child")
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", bogus_parent / "child")

        try:
            raise RuntimeError("original failure")
        except RuntimeError as exc:
            # Must not raise even though directory creation will fail.
            service_module._write_bootstrap_failure(exc)


class TestStartServiceDispatcher:
    """``_start_service_dispatcher`` must distinguish *unexpected* crashes
    from clean SCM exit signals.

    The bootstrap log exists for crashes that happen before
    ``SvcDoRun`` is reachable (broken venv, missing ``pywin32``,
    import-time errors). ``SystemExit`` is the canonical "exit with a
    non-zero code" mechanism the in-process loop uses to ask the SCM
    to restart the service after an upgrade — treating those as
    bootstrap failures would append a fresh traceback on every clean
    upgrade restart, defeating the purpose of the channel.
    """

    def test_unexpected_exception_writes_bootstrap_log_and_reraises(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        from data_hub_watcher import constants

        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", tmp_path)
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", tmp_path)

        sm = sys.modules["servicemanager"]
        sm.StartServiceCtrlDispatcher.side_effect = RuntimeError("dispatcher exploded")

        with pytest.raises(RuntimeError, match="dispatcher exploded"):
            service_module._start_service_dispatcher()

        bootstrap_log = tmp_path / "service-bootstrap.log"
        assert bootstrap_log.exists()
        contents = bootstrap_log.read_text(encoding="utf-8")
        assert "dispatcher exploded" in contents
        assert "RuntimeError" in contents

    def test_systemexit_propagates_without_bootstrap_log(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # The upgrade-restart path raises ``SystemExit(1)`` inside
        # ``_run_service_loop``. If pywin32 propagates that out of
        # ``StartServiceCtrlDispatcher`` (version-dependent behavior),
        # we must NOT write a misleading "bootstrap failure" entry —
        # the watcher exited cleanly to trigger the SCM's recovery
        # action, not because of a bootstrap-window crash.
        from data_hub_watcher import constants

        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", tmp_path)
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", tmp_path)

        sm = sys.modules["servicemanager"]
        sm.StartServiceCtrlDispatcher.side_effect = SystemExit(1)

        with pytest.raises(SystemExit) as excinfo:
            service_module._start_service_dispatcher()

        assert excinfo.value.code == 1
        assert not (tmp_path / "service-bootstrap.log").exists()

    def test_keyboard_interrupt_propagates_without_bootstrap_log(
        self,
        service_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        # Operator Ctrl-C from ``win32serviceutil debug`` (the
        # debug-in-foreground path referenced in the troubleshooting
        # guide) must also be treated as a clean exit signal.
        from data_hub_watcher import constants

        monkeypatch.setattr(constants, "WATCHER_LOG_DIR", tmp_path)
        monkeypatch.setattr(service_module, "WATCHER_LOG_DIR", tmp_path)

        sm = sys.modules["servicemanager"]
        sm.StartServiceCtrlDispatcher.side_effect = KeyboardInterrupt()

        with pytest.raises(KeyboardInterrupt):
            service_module._start_service_dispatcher()

        assert not (tmp_path / "service-bootstrap.log").exists()

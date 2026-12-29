"""Unit tests for config revisions (watcher 1.4.0, settings from Data Hub in 1.5.0).

Covers `runtime.WatcherSupervisor` end to end against a mocked API client:
applying a revision by rebuilding the runtime in the same process, rejecting a
revision whose folder is missing, the waiting state, and the settings at start
(table D). The runtimes are real (real `StateDB`, monitor and heartbeat threads)
so the tests exercise the actual rebuild, not a stand-in.
"""

from __future__ import annotations
import collections
import functools
import itertools
import json
import logging
import os
import shutil
import sqlite3
import sys
import threading
import time
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
import requests
import yaml
from watchdog.events import DirDeletedEvent, DirMovedEvent, FileDeletedEvent
from watchdog.observers.polling import PollingObserver

from data_hub_watcher import folder_probe, models, runtime
from data_hub_watcher import monitor as monitor_module
from data_hub_watcher.api_client import DEFAULT_TIMEOUT, ApiError, DataHubClient
from data_hub_watcher.config_io import load_config, save_config
from data_hub_watcher.constants import (
    DEFAULT_CHECK_INTERVAL_TICKS,
    DEFAULT_IDLE_TICKS_REQUIRED,
    HEARTBEAT_INTERVAL_SECONDS,
    MONITOR_RESTART_WINDOW_SECONDS,
    NO_SETTINGS_STATUS_REASON,
    SETTINGS_UNAVAILABLE_STATUS_REASON,
    STOP_BUDGET_SECONDS,
    STOP_FLUSH_WAIT_SECONDS,
    SYSTEM_SHUTDOWN_HTTP_TIMEOUT,
    UPGRADE_HANDOFF_TIMEOUT_SECONDS,
)
from data_hub_watcher.events import EventType
from data_hub_watcher.heartbeat import HeartbeatLoop
from data_hub_watcher.models import (
    ConfigChecksumResponse,
    ConfigRevisionResponse,
    HeartbeatResponse,
    InstrumentConfig,
    MultipartPartUrl,
    MultipartPartUrlsResponse,
    PcConfigRevisionCreated,
    PresignedUploadResponse,
    RunDetectionConfig,
    RunningConfig,
)
from data_hub_watcher.monitor import FileMonitor
from data_hub_watcher.remote_config import settings_dict
from data_hub_watcher.runtime import (
    NO_SETTINGS_REASON,
    SETTINGS_UNAVAILABLE_REASON,
    StartupRow,
    WatcherRuntime,
    WatcherSupervisor,
    startup_row,
)
from data_hub_watcher.state import AppliedConfig, StateDB
from data_hub_watcher.updater import UpgradeHandoff

WATCHER_ID = "w-test"


def _settings(watch_dir: Path, **overrides: Any) -> dict[str, Any]:
    settings: dict[str, Any] = {
        "watch_directory": str(watch_dir),
        "file_patterns": ["*.csv"],
        "run_detection": {"pattern": r"^([^_]+)", "recursive": False},
        "upload_mode": "auto",
        "stability_period_seconds": 5,
        "max_stability_wait_seconds": 300,
        "upload_parallelism": 4,
    }
    settings.update(overrides)
    return settings


def _revision(
    number: int, settings: dict[str, Any], *, status: str = "pending", source: str = "web"
) -> ConfigRevisionResponse:
    return ConfigRevisionResponse(
        revision=number,
        source=source,
        status=status,
        settings=settings,
        created_at=datetime.now(timezone.utc),
    )


def _client() -> MagicMock:
    client = MagicMock(name="DataHubClient")
    client.get_config_checksum.return_value = None
    client.push_config.return_value = ConfigChecksumResponse(config_checksum="sha256:x")
    client.get_latest_config_revision.return_value = None
    client.list_config_revisions.return_value = []
    client.send_heartbeat.return_value = HeartbeatResponse(ok=True)
    return client


def _cfg(watch_dir: Path) -> RunningConfig:
    return RunningConfig(
        version=1,
        environment="staging",
        api_base_urls={"staging": "https://staging.example.test/api/v1"},
        watcher_ids={"staging": WATCHER_ID},
        # Baseline the files already on disk at first start so the tests
        # don't race the stability checker uploading them.
        initial_scan="new-only",
        instrument=InstrumentConfig(
            id="test-instrument",
            watch_directory=watch_dir,
            file_patterns=["*.csv"],
            upload_mode="auto",
            run_detection=RunDetectionConfig(pattern=r"^([^_]+)", recursive=False),
        ),
    )


# The `unrecorded_reason` of the record `_Env.write_config` stores. A record with no revision
# and a reason is a watcher that runs its settings with no revision of them in Data Hub, so
# its applied revision starts as `None` and revision 1 is the first change a test sends.
NO_REVISION_YET = "test: no revision yet"


class _Env:
    """A config file, state DB path and mocked client under *tmp_path*."""

    def __init__(self, tmp_path: Path) -> None:
        self.tmp_path = tmp_path
        self.watch_dir = tmp_path / "data"
        self.watch_dir.mkdir()
        (self.watch_dir / "RUN001_sample.csv").write_text("a,b\n1,2\n")
        self.config_path = tmp_path / "config.yaml"
        self.db_path = tmp_path / "state" / "watcher.staging.db"
        self.client = _client()
        self.supervisors: list[WatcherSupervisor] = []
        # The config `write_config` wrote last.
        self.written: RunningConfig | None = None

    def write_config(
        self,
        cfg: RunningConfig,
        *,
        revision: int | None = None,
        unrecorded_reason: str | None = NO_REVISION_YET,
    ) -> RunningConfig:
        """Write *cfg*'s connection to config.yaml and its settings to the record.

        With no *revision*, the record has `NO_REVISION_YET` (see there) unless the test
        passes another *unrecorded_reason*.
        """
        save_config(cfg.connection(), self.config_path)
        self.written = cfg
        self.store_record(
            AppliedConfig(
                WATCHER_ID,
                revision,
                settings_dict(cfg.instrument),
                None if revision is not None else unrecorded_reason,
            )
        )
        return cfg

    def store_record(self, record: AppliedConfig) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        db = StateDB(self.db_path)
        try:
            db.record_applied_config(record)
        finally:
            db.close()

    def write_legacy_config(self, cfg: RunningConfig) -> None:
        """Write config.yaml the way a watcher before 1.5.0 did, with the settings in it."""
        data = cfg.connection().model_dump(mode="json")
        data["instrument"] = {"id": cfg.instrument.id, **settings_dict(cfg.instrument)}
        self.config_path.write_text(yaml.safe_dump(data), encoding="utf-8")

    def supervisor(
        self, cfg: RunningConfig | None = None, *, upgrade_handoff: UpgradeHandoff | None = None
    ) -> WatcherSupervisor:
        """A supervisor that runs *cfg* (`_cfg` by default), written by `write_config`.

        A *cfg* that the test wrote itself, with other arguments, is not written again.
        """
        if cfg is None:
            cfg = _cfg(self.watch_dir)
        if cfg is not self.written:
            self.write_config(cfg)
        sup = WatcherSupervisor(
            client=self.client,
            cfg=cfg.connection(),
            config_path=self.config_path,
            db_path=self.db_path,
            config_dir=self.tmp_path,
            role="Watcher",
            host="test-host",
            upgrade_handoff=upgrade_handoff,
        )
        self.supervisors.append(sup)
        return sup

    def record(self) -> AppliedConfig | None:
        """The record of the applied settings in the state database."""
        db = StateDB(self.db_path)
        try:
            return db.applied_config()
        finally:
            db.close()

    def saved_instrument(self) -> dict[str, Any]:
        """The settings in the record of the applied settings."""
        record = self.record()
        assert record is not None
        return record.settings

    def results(self) -> list[tuple[Any, ...]]:
        return [c.args for c in self.client.report_config_revision_result.call_args_list]

    def state(self) -> StateDB:
        return StateDB(self.db_path)


@pytest.fixture
def env(tmp_path: Path) -> Iterator[_Env]:
    e = _Env(tmp_path)
    try:
        yield e
    finally:
        for sup in e.supervisors:
            if sup.rt is not None or sup.waiting_reason is not None:
                sup.stop(stopped_message="test teardown")


def _instrument(sup: WatcherSupervisor) -> InstrumentConfig:
    """The settings *sup* runs."""
    assert sup.cfg is not None
    return sup.cfg.instrument


def _deliver(sup: WatcherSupervisor, latest: int | None) -> None:
    """Simulate a heartbeat reply carrying *latest*, then handle it."""
    sup._on_heartbeat_revision(latest)
    sup.poll(timeout=0)


class TestApplyInProcess:
    def test_a_rebuild_keeps_the_runs_found_deleted(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        old_rt.uploader._deleted_runs.add("RUN001")

        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        sup._on_heartbeat_revision(2)
        assert sup.poll(timeout=0) is False

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        # A change of config is not a restart, so the run is still left alone.
        assert "RUN001" in new_rt.detector._deleted_runs
        assert "RUN001" in new_rt.uploader._deleted_runs

    def test_revision_rebuilds_runtime_without_exiting(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None

        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        env.client.push_config.reset_mock()
        sup._on_heartbeat_revision(2)
        # `poll` returning False means the process keeps running.
        assert sup.poll(timeout=0) is False

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        # The new filters are live in the rebuilt monitor.
        assert new_rt.monitor._patterns == ["*.csv", "*.txt"]
        assert new_rt.monitor._matches_name("later.txt")
        assert not old_rt.monitor._matches_name("later.txt")
        assert new_rt.heartbeat._thread is not None and new_rt.heartbeat._thread.is_alive()
        # The rebuild is not a stop: no "stopped" heartbeat, no WATCHER_STOPPED.
        statuses = [c.args[1]["status"] for c in env.client.send_heartbeat.call_args_list]
        assert "stopped" not in statuses
        flushed = [
            e["event_type"] for c in env.client.send_events.call_args_list for e in c.args[1]
        ]
        assert EventType.WATCHER_STOPPED.value not in flushed
        assert flushed.count(EventType.WATCHER_STARTED.value) == 2
        # Recorded and reported. Nothing is pushed, and config.yaml is left alone: the
        # settings live in Data Hub.
        assert env.saved_instrument()["file_patterns"] == ["*.csv", "*.txt"]
        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        env.client.push_config.assert_not_called()
        assert "file_patterns" not in env.config_path.read_text(encoding="utf-8")
        assert sup.applied_revision == 2
        # The heartbeat now reports the new applied revision.
        payload = new_rt.heartbeat._build_payload("watching")
        assert payload["config_revision"] == 2
        record = env.record()
        assert record is not None and record.revision == 2

    def test_widening_revision_rescans_existing_files_as_report_only(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_txt = env.watch_dir / "RUN002_old.txt"
        old_txt.write_text("x\n")
        past = old_txt.stat().st_mtime - 600
        os.utime(old_txt, (past, past))
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        _deliver(sup, 2)

        assert sup.rt is not None
        assert sup.rt.monitor._report_only_paths == {old_txt}

    def test_next_rebuild_keeps_reporting_files_the_earlier_change_matched(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_txt = env.watch_dir / "RUN002_old.txt"
        old_txt.write_text("x\n")
        past = old_txt.stat().st_mtime - 600
        os.utime(old_txt, (past, past))
        widened = _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        env.client.get_latest_config_revision.return_value = _revision(2, widened)
        _deliver(sup, 2)
        assert sup.rt is not None and sup.rt.monitor._report_only_paths == {old_txt}

        # A second change that doesn't widen anything arrives before the first
        # rebuild's scan has reported the file.
        env.client.get_latest_config_revision.return_value = _revision(
            3, {**widened, "stability_period_seconds": 10}
        )
        _deliver(sup, 3)

        assert sup.applied_revision == 3
        assert sup.rt is not None and sup.rt.monitor._stability_period == 10
        assert sup.rt.monitor._report_only_paths == {old_txt}

    def test_non_widening_revision_rescans_normally(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, stability_period_seconds=10)
        )

        _deliver(sup, 2)

        assert sup.rt is not None
        assert sup.rt.monitor._report_only is None
        assert sup.rt.monitor._stability_period == 10

    def test_folder_is_saved_as_typed_in_the_web_app(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        # A path that resolves to another one, like a mapped drive that
        # resolves to a UNC path on Windows. The server can't tell the two are
        # the same folder, so `config edit` must start from the form typed in the
        # web app, or keeping it would look like a change.
        link = env.tmp_path / "data-link"
        link.symlink_to(env.watch_dir, target_is_directory=True)
        typed = str(link)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, watch_directory=typed, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        assert env.saved_instrument()["watch_directory"] == typed
        # The running config uses the resolved path.
        assert sup.cfg is not None
        assert _instrument(sup).watch_directory == env.watch_dir.resolve()

    def test_the_config_file_is_left_alone_and_the_record_takes_the_settings(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        before = env.config_path.read_bytes()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, upload_mode="manual", upload_parallelism=2)
        )
        _deliver(sup, 2)

        assert env.config_path.read_bytes() == before
        record = env.record()
        assert record is not None
        assert record.revision == 2
        assert record.watcher_id == WATCHER_ID
        assert record.settings["upload_mode"] == "manual"
        assert record.settings["upload_parallelism"] == 2
        assert sup.cfg is not None and sup.cfg.initial_scan == "new-only"
        assert sup.rt is not None and sup.rt.detector._upload_cb is None

    def test_matching_file_is_left_alone(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        before = env.config_path.read_bytes()
        env.client.get_latest_config_revision.return_value = _revision(2, _settings(env.watch_dir))
        env.client.push_config.reset_mock()

        _deliver(sup, 2)

        assert env.config_path.read_bytes() == before
        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        env.client.push_config.assert_not_called()

    def test_older_revision_than_applied_is_not_refetched(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )
        _deliver(sup, 2)
        env.client.get_latest_config_revision.reset_mock()

        _deliver(sup, 2)
        _deliver(sup, None)

        env.client.get_latest_config_revision.assert_not_called()


def _wait_until(condition: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting for the condition")
        time.sleep(0.01)


def _signal_on_call(monkeypatch: pytest.MonkeyPatch, owner: Any, name: str) -> threading.Event:
    """An event that is set when `owner.name` is called, for a test that must act during a wait."""
    called = threading.Event()
    real = getattr(owner, name)

    def spy(*args: Any, **kwargs: Any) -> Any:
        called.set()
        return real(*args, **kwargs)

    monkeypatch.setattr(owner, name, spy)
    return called


def _is_pending(monitor: FileMonitor, name: str) -> bool:
    return any(p.name == name for p in list(monitor._pending))


@pytest.fixture
def polling_observer(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give each `FileMonitor` built from now on watchdog's polling observer.

    It watches from the moment `start` returns, and waits for no operating system events,
    which on macOS can come seconds late or miss a folder deleted right after the start.
    """
    monkeypatch.setattr(
        monitor_module, "Observer", functools.partial(PollingObserver, timeout=0.05)
    )


class TestRebuildDuringPartUploads:
    """A rebuild while a large file's parts upload on their own threads (watcher 1.3.0)."""

    PART_SIZE = 64
    PART_COUNT = 4

    def test_parts_still_sending_at_the_limit_are_cut_off_before_the_new_runtime_starts(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # An auto-mode upload an earlier start never finished, so the first
        # runtime's upload worker sends it as soon as it starts.
        big = env.watch_dir / "RUN009_big.csv"
        big.write_bytes(bytes(i % 251 for i in range(self.PART_SIZE * self.PART_COUNT)))
        cfg = env.write_config(_cfg(env.watch_dir))
        state = env.state()
        try:
            state.record_report(
                "RUN009", [], new_run=False, pending_relative_paths=["RUN009_big.csv"]
            )
        finally:
            state.close()

        upload_numbers = itertools.count(1)

        def presign(*args: Any, **kwargs: Any) -> PresignedUploadResponse:
            return PresignedUploadResponse(
                upload_type="multipart",
                upload_id=f"upload-{next(upload_numbers)}",
                part_size=self.PART_SIZE,
                part_count=self.PART_COUNT,
                s3_bucket="test-bucket",
                s3_key="test-instrument/RUN009/RUN009_big.csv",
                file_id=9,
                expires_in=900,
                already_uploaded=False,
            )

        def part_urls(file_id: int, upload_id: str, numbers: list[int]) -> Any:
            return MultipartPartUrlsResponse(
                expires_in=900,
                parts=[
                    MultipartPartUrl(
                        part_number=n, upload_url=f"https://s3.example/{upload_id}/{n}"
                    )
                    for n in numbers
                ],
            )

        env.client.request_upload_url.side_effect = presign
        env.client.get_part_urls.side_effect = part_urls

        # While `slow` is set, a part sends nothing and ends only when it is cut off. The
        # limit lets a runtime that never cuts it off fail the test instead of hanging.
        slow = threading.Event()
        slow.set()
        lock = threading.Lock()
        sending: collections.Counter[str] = collections.Counter()
        # The threads that sent the first upload's parts.
        senders: set[threading.Thread] = set()

        def put(session: Any, url: str, *, data: Any, **kwargs: Any) -> MagicMock:
            upload_id = url.split("/")[-2]
            with lock:
                sending[upload_id] += 1
                if upload_id == "upload-1":
                    senders.add(threading.current_thread())
            try:
                give_up_at = time.monotonic() + 30
                while slow.is_set() and time.monotonic() < give_up_at:
                    # Reads nothing, and raises once the upload is cut off.
                    data.read(0)
                    time.sleep(0.01)
                data.read()
            finally:
                with lock:
                    sending[upload_id] -= 1
            response = MagicMock()
            response.headers = {"ETag": f'"{url}"'}
            return response

        monkeypatch.setattr(requests.Session, "put", put)
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 0.2)

        sup = env.supervisor(cfg)
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        # All four parts are sending at once, within upload_parallelism (4).
        _wait_until(lambda: sending["upload-1"] == self.PART_COUNT)
        with lock:
            old_part_threads = list(senders)
        assert len(old_part_threads) == self.PART_COUNT

        real_build = runtime.build_runtime
        sending_at_rebuild: list[int] = []
        old_threads_at_rebuild: list[list[threading.Thread]] = []

        def build(**kwargs: Any) -> Any:
            with lock:
                sending_at_rebuild.append(sum(sending.values()))
            old_threads_at_rebuild.append([t for t in old_part_threads if t.is_alive()])
            slow.clear()
            return real_build(**kwargs)

        monkeypatch.setattr(runtime, "build_runtime", build)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, upload_parallelism=2)
        )

        _deliver(sup, 2)

        # No part of the old runtime was still sending when the new one was
        # built, and nothing of it is left to write to its closed state DB.
        assert sending_at_rebuild == [0]
        assert old_threads_at_rebuild == [[]]
        assert not old_rt.state_db._connections
        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        new_rt = sup.rt
        assert new_rt is not None
        assert new_rt.uploader._parallelism == 2

        # The interrupted file kept its pending_uploads row, so the new
        # runtime sends it again from the start and finishes it.
        def pending() -> list[str]:
            state = env.state()
            try:
                return [p.relative_path for p in state.pending_uploads()]
            finally:
                state.close()

        _wait_until(lambda: pending() == [])
        [complete] = env.client.complete_multipart_upload.call_args_list
        assert complete.args[1] == "upload-2"
        # Being cut off isn't a failure.
        sup.reporter.flush()
        flushed = [
            e["event_type"] for c in env.client.send_events.call_args_list for e in c.args[1]
        ]
        assert EventType.UPLOAD_FAILED.value not in flushed
        assert flushed.count(EventType.FILE_UPLOADED.value) == 1


class TestUpgradeMarker:
    """The post-upgrade marker is checked once per process, never on a rebuild."""

    def _event_types(self, env: _Env) -> list[str]:
        return [e["event_type"] for c in env.client.send_events.call_args_list for e in c.args[1]]

    def test_rebuild_leaves_a_freshly_written_marker_alone(self, env: _Env) -> None:
        from data_hub_watcher.updater import upgrade_marker_path, write_upgrade_marker
        from data_hub_watcher.upgrade_worker import upgrade_request_path, write_upgrade_request

        sup = env.supervisor()
        sup.start()
        # The updater dispatched an upgrade to the Windows worker on the same
        # heartbeat tick that announced a new revision.
        write_upgrade_marker(env.tmp_path, target_version="9.9.9", previous_version="1.4.0")
        write_upgrade_request(
            env.tmp_path,
            target_version="9.9.9",
            pkg_spec="data-hub-watcher==9.9.9",
            uv_executable="uv",
            index_url="https://example.test/simple",
            previous_version="1.4.0",
            install_method="uv-tool",
        )
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)
        assert sup.rt is not None
        sup.rt.reporter.flush()

        assert upgrade_marker_path(env.tmp_path).exists()
        assert upgrade_request_path(env.tmp_path).exists()
        assert EventType.UPDATE_FAILED.value not in self._event_types(env)

    def test_waiting_at_startup_still_reports_the_update(self, env: _Env) -> None:
        from data_hub_watcher.constants import WATCHER_VERSION
        from data_hub_watcher.updater import upgrade_marker_path, write_upgrade_marker

        write_upgrade_marker(env.tmp_path, target_version=WATCHER_VERSION, previous_version="1.2.3")
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")))
        sup.start()
        sup.reporter.flush()

        assert sup.waiting_reason is not None
        assert not upgrade_marker_path(env.tmp_path).exists()
        assert EventType.UPDATE_SUCCEEDED.value in self._event_types(env)


class TestRejectMissingFolder:
    def test_missing_folder_is_rejected_and_old_config_keeps_running(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        before = env.config_path.read_text(encoding="utf-8")
        missing = env.tmp_path / "does-not-exist"
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(missing, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        assert sup.rt is old_rt
        assert _instrument(sup).file_patterns == ["*.csv"]
        assert env.config_path.read_text(encoding="utf-8") == before
        [(watcher_id, number, status, reason)] = env.results()
        assert (watcher_id, number, status) == (WATCHER_ID, 2, "rejected")
        assert "watch_directory not found" in reason
        assert str(missing) in reason
        assert sup.seen_revision == 2
        assert sup.applied_revision is None

    def test_rejected_revision_is_never_refetched(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.tmp_path / "missing")
        )
        _deliver(sup, 2)
        env.client.get_latest_config_revision.reset_mock()

        # The server keeps replying with the rejected revision.
        _deliver(sup, 2)
        _deliver(sup, 2)

        env.client.get_latest_config_revision.assert_not_called()

        # ... even after a restart, because "seen" is persisted.
        sup.stop(stopped_message="restart")
        env.client.get_config_checksum.return_value = ConfigChecksumResponse(
            config_checksum="ignored"
        )
        restarted = env.supervisor(sup.cfg)
        restarted.start()
        env.client.get_latest_config_revision.reset_mock()
        _deliver(restarted, 2)
        env.client.get_latest_config_revision.assert_not_called()

    def test_invalid_regex_is_rejected(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        two_groups = {"pattern": "^([^_]+)_(.*)", "recursive": False}
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, run_detection=two_groups)
        )

        _deliver(sup, 2)

        [(_, _, status, reason)] = env.results()
        assert status == "rejected"
        assert "exactly 1 capture group" in reason

    def test_unsent_result_is_retried_on_a_later_heartbeat(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.tmp_path / "missing")
        )
        env.client.report_config_revision_result.side_effect = [
            ApiError("offline", status_code=0),
            None,
        ]

        # The start fetched the latest revision once, as every start does.
        env.client.get_latest_config_revision.reset_mock()

        _deliver(sup, 2)
        assert sup._unsent_result is not None
        _deliver(sup, 2)

        assert [r[2] for r in env.results()] == ["rejected", "rejected"]
        assert sup._unsent_result is None
        env.client.get_latest_config_revision.assert_called_once()

    def test_unreadable_result_reply_is_retried_and_the_record_is_still_written(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )
        # A proxy answered with a page that isn't JSON.
        env.client.report_config_revision_result.side_effect = [
            ValueError("Expecting value: line 1 column 1 (char 0)"),
            None,
        ]

        _deliver(sup, 2)

        assert sup.applied_revision == 2
        assert sup._unsent_result == {"revision": 2, "status": "applied", "reason": None}
        record = env.record()
        assert record is not None and record.revision == 2
        _deliver(sup, 2)
        assert [r[1:3] for r in env.results()] == [(2, "applied"), (2, "applied")]
        assert sup._unsent_result is None

    def test_config_file_switched_to_another_environment_is_not_overwritten(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        # `config set-environment production` ran while the watcher was up. Until it
        # restarts, it is still the staging watcher, and applies staging's revisions.
        switched = _cfg(env.watch_dir).model_copy(
            update={"environment": "production", "watcher_ids": {"production": "w-prod"}}
        )
        save_config(switched.connection(), env.config_path)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        saved = yaml.safe_load(env.config_path.read_text(encoding="utf-8"))
        assert saved["environment"] == "production"

    def test_start_failure_rolls_back_and_rejects(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        original = env.config_path.read_bytes()
        sup.start()
        real_start = runtime.start_runtime
        attempts: list[list[str]] = []

        def flaky_start(rt: Any, **kwargs: Any) -> None:
            attempts.append(list(rt.monitor._patterns))
            if len(attempts) == 1:
                raise OSError("cannot watch")
            real_start(rt, **kwargs)

        monkeypatch.setattr(runtime, "start_runtime", flaky_start)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        assert attempts == [["*.txt"], ["*.csv"]]
        assert sup.rt is not None
        assert _instrument(sup).file_patterns == ["*.csv"]
        # config.yaml is never written, and the record still has the settings that run.
        assert env.config_path.read_bytes() == original
        assert env.saved_instrument()["file_patterns"] == ["*.csv"]
        [(_, number, status, reason)] = env.results()
        assert (number, status) == (2, "rejected")
        assert "cannot watch" in reason
        assert sup.applied_revision is None

    def test_error_after_teardown_rolls_back_instead_of_going_silent(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        before = env.config_path.read_bytes()
        elsewhere = env.tmp_path / "elsewhere"
        elsewhere.mkdir()

        def locked() -> None:
            raise sqlite3.OperationalError("database is locked")

        # Fails after the old loops have stopped, before the new ones start.
        monkeypatch.setattr(sup, "_forget_old_folder_uploads", locked)
        env.client.get_latest_config_revision.return_value = _revision(2, _settings(elsewhere))

        _deliver(sup, 2)

        assert sup.rt is not None
        assert sup.rt.heartbeat._thread is not None and sup.rt.heartbeat._thread.is_alive()
        assert _instrument(sup).watch_directory == env.watch_dir.resolve()
        assert env.config_path.read_bytes() == before
        [(_, number, status, reason)] = env.results()
        assert (number, status) == (2, "rejected")
        assert "database is locked" in reason


class TestWaitingState:
    def _missing_cfg(self, env: _Env) -> RunningConfig:
        cfg = _cfg(env.tmp_path / "later")
        return env.write_config(cfg)

    def test_missing_folder_at_startup_waits_and_sends_waiting_heartbeats(self, env: _Env) -> None:
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()

        assert sup.rt is None
        assert sup.waiting_reason is not None
        assert "watch_directory not found" in sup.waiting_reason
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "waiting"
        assert payload["status_reason"] == sup.waiting_reason
        assert "config_revision" in payload

    def test_resumes_when_the_folder_appears(self, env: _Env) -> None:
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()
        waiting = sup._waiting
        assert waiting is not None

        # Still missing: a tick changes nothing.
        assert waiting.heartbeat._on_tick is not None
        waiting.heartbeat._on_tick()
        sup.poll(timeout=0)
        assert sup.rt is None

        (env.tmp_path / "later").mkdir()
        assert waiting.heartbeat._on_tick is not None
        waiting.heartbeat._on_tick()
        sup.poll(timeout=0)

        assert sup.waiting_reason is None
        assert sup.rt is not None
        assert sup.rt.monitor._watch_dir == (env.tmp_path / "later").resolve()

    def test_resumes_when_a_revision_fixes_the_folder(self, env: _Env) -> None:
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(1, _settings(env.watch_dir))
        waiting = sup._waiting
        assert waiting is not None

        # The waiting heartbeat's reply announces the fixing revision.
        env.client.send_heartbeat.return_value = HeartbeatResponse(ok=True, config_revision=1)
        waiting.heartbeat._send_heartbeat("waiting")
        sup.poll(timeout=0)

        assert sup.waiting_reason is None
        assert sup.rt is not None
        assert _instrument(sup).watch_directory == env.watch_dir.resolve()
        assert env.saved_instrument()["watch_directory"] == str(env.watch_dir.resolve())
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]

    def test_start_that_keeps_failing_queues_events_only_when_the_reason_changes(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from data_hub_watcher.monitor import FileMonitor

        def events() -> list[tuple[str, str | None]]:
            """Started events and waiting errors flushed so far, in order."""
            sup.reporter.flush()
            flushed = [e for c in env.client.send_events.call_args_list for e in c.args[1]]
            return [
                (e["event_type"], (e.get("details") or {}).get("reason"))
                for e in flushed
                if e["event_type"] == "watcher_started"
                or (e.get("details") or {}).get("kind") == "watch_directory_unavailable"
            ]

        def tick() -> None:
            waiting = sup._waiting
            assert waiting is not None
            assert waiting.heartbeat._on_tick is not None
            waiting.heartbeat._on_tick()
            sup.poll(timeout=0)

        def heartbeat_reason() -> str | None:
            waiting = sup._waiting
            assert waiting is not None
            return waiting.heartbeat._build_payload("waiting").get("status_reason")

        sup = env.supervisor(self._missing_cfg(env))
        sup.start()
        assert events() == [
            ("watcher_started", None),
            ("error", sup.waiting_reason),
        ]

        # The folder appears, but watching it fails every time.
        failure = OSError("inotify watch limit reached")
        attempts: list[int] = []

        def failing_start(_self: FileMonitor) -> None:
            attempts.append(1)
            raise failure

        monkeypatch.setattr(FileMonitor, "start", failing_start)
        (env.tmp_path / "later").mkdir()
        tick()
        assert len(attempts) == 1  # tried straight away
        reason = "could not start watching: inotify watch limit reached"
        assert sup.waiting_reason == reason
        assert heartbeat_reason() == reason
        assert events()[2:] == [("error", reason)]

        # The next ticks fall inside the backoff, so nothing is retried.
        tick()
        tick()
        assert len(attempts) == 1

        # Retries that fail the same way queue nothing, not even the started
        # event the attempt would have queued.
        for _ in range(3):
            sup._next_start_attempt = 0.0
            tick()
        assert len(attempts) == 4
        assert events()[3:] == []

        # A different failure is a new reason, reported once.
        failure = OSError("permission denied")
        sup._next_start_attempt = 0.0
        tick()
        assert events()[3:] == [("error", "could not start watching: permission denied")]

        # The folder goes away: the reason changes, and once it is back the
        # watcher tries again at once.
        (env.tmp_path / "later").rmdir()
        tick()
        assert sup.waiting_reason is not None
        assert "watch_directory not found" in sup.waiting_reason
        assert heartbeat_reason() == sup.waiting_reason
        assert events()[4:] == [("error", sup.waiting_reason)]
        (env.tmp_path / "later").mkdir()
        monkeypatch.undo()
        tick()

        assert sup.rt is not None
        assert events()[5:] == [("watcher_started", None)]
        started = [
            e["message"]
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
            if e["event_type"] == "watcher_started"
        ]
        assert started[-1] == "Watcher resumed on test-host"

    def test_waiting_keeps_the_production_timers_without_overrides(self, env: _Env) -> None:
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()

        waiting = sup._waiting
        assert waiting is not None
        assert waiting.heartbeat._interval == HEARTBEAT_INTERVAL_SECONDS
        assert waiting.updater._check_interval_ticks == DEFAULT_CHECK_INTERVAL_TICKS
        assert waiting.updater._idle_ticks_required == DEFAULT_IDLE_TICKS_REQUIRED

    def test_waiting_heartbeat_and_updater_use_the_test_only_overrides(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A waiting watcher builds its own heartbeat and updater, not through
        # `build_runtime`, so it has to read the overrides itself.
        monkeypatch.setenv("DATA_HUB_WATCHER_HEARTBEAT_INTERVAL_SECONDS", "7")
        monkeypatch.setenv("DATA_HUB_WATCHER_UPDATE_CHECK_INTERVAL_TICKS", "3")
        monkeypatch.setenv("DATA_HUB_WATCHER_UPDATE_IDLE_TICKS", "2")
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()

        waiting = sup._waiting
        assert waiting is not None
        assert waiting.heartbeat._interval == 7
        assert waiting.updater._check_interval_ticks == 3
        assert waiting.updater._idle_ticks_required == 2

    def test_start_failure_backoff_counts_in_overridden_heartbeat_intervals(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from data_hub_watcher.monitor import FileMonitor

        def failing_start(_self: FileMonitor) -> None:
            raise OSError("inotify watch limit reached")

        def tick() -> None:
            waiting = sup._waiting
            assert waiting is not None
            assert waiting.heartbeat._on_tick is not None
            waiting.heartbeat._on_tick()
            sup.poll(timeout=0)

        def seconds_until_next_attempt() -> float:
            return sup._next_start_attempt - time.monotonic()

        monkeypatch.setenv("DATA_HUB_WATCHER_HEARTBEAT_INTERVAL_SECONDS", "7")
        monkeypatch.setattr(FileMonitor, "start", failing_start)
        sup = env.supervisor(self._missing_cfg(env))
        sup.start()
        (env.tmp_path / "later").mkdir()

        # The first failure waits one heartbeat interval before the next try
        # (a minute in production), the second two.
        tick()
        assert 0 < seconds_until_next_attempt() <= 7
        sup._next_start_attempt = 0.0
        tick()
        assert 7 < seconds_until_next_attempt() <= 14


class _DeadShare:
    """A stand-in for `watch_directory_problem` that blocks like a stat on a hung share."""

    def __init__(self) -> None:
        self.release = threading.Event()
        self.calls: list[Path] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(models, "watch_directory_problem", self)

    def __call__(self, path: Path) -> str | None:
        self.calls.append(path)
        # Longer than any test waits for the check, so a check that waited would fail it.
        self.release.wait(30)
        return None


@pytest.fixture
def dead_share() -> Iterator[_DeadShare]:
    share = _DeadShare()
    try:
        yield share
    finally:
        # Lets the thread of a look that is still blocked end.
        share.release.set()


class TestWatchFolderVanishesWhileWatching:
    """The watch folder disappears under a running watcher (watcher 1.4.3).

    The watcher moves to the waiting state, as it does when the folder is missing
    at start, and starts watching again once the folder is back.
    """

    PART_SIZE = 64
    PART_COUNT = 4

    @pytest.fixture(autouse=True)
    def _a_short_confirmation_wait(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Look again after 50 ms, not 3 s. The tests of the confirmation set their own."""
        monkeypatch.setattr(runtime, "FOLDER_CONFIRM_DELAY_SECONDS", 0.05)

    @pytest.fixture(autouse=True)
    def _only_the_test_reports_the_folder_gone(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Ignore watchdog's own report of a deleted folder, so a tick is what is tested.

        The tests that hand the event handler an event themselves still work: they call it
        from the test's thread, and watchdog's runs on its observer's.
        """
        from data_hub_watcher import monitor as monitor_module

        real = monitor_module._EventHandler._note_root_event

        def from_the_test_only(handler: Any, event: Any) -> None:
            if threading.current_thread() is threading.main_thread():
                real(handler, event)

        monkeypatch.setattr(monitor_module._EventHandler, "_note_root_event", from_the_test_only)

    @staticmethod
    def _tick(sup: WatcherSupervisor) -> None:
        """One heartbeat tick of the running runtime, then the supervisor's poll."""
        assert sup.rt is not None
        sup._folder_check_due.clear()
        assert sup.rt.heartbeat._on_tick is not None
        sup.rt.heartbeat._on_tick()
        assert sup._folder_check_due.is_set()
        sup.poll(timeout=0)

    @staticmethod
    def _waiting_tick(sup: WatcherSupervisor) -> None:
        waiting = sup._waiting
        assert waiting is not None
        assert waiting.heartbeat._on_tick is not None
        waiting.heartbeat._on_tick()
        sup.poll(timeout=0)

    @staticmethod
    def _events(env: _Env, sup: WatcherSupervisor) -> list[dict[str, Any]]:
        sup.reporter.flush()
        return [e for c in env.client.send_events.call_args_list for e in c.args[1]]

    @staticmethod
    def _started_messages(events: list[dict[str, Any]]) -> list[str]:
        return [e["message"] for e in events if e["event_type"] == "watcher_started"]

    @staticmethod
    def _unavailable_reasons(events: list[dict[str, Any]]) -> list[str]:
        return [
            e["details"]["reason"]
            for e in events
            if (e.get("details") or {}).get("kind") == "watch_directory_unavailable"
        ]

    def test_a_tick_with_the_folder_gone_moves_the_watcher_to_waiting(
        self, env: _Env, caplog: pytest.LogCaptureFixture
    ) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        assert self._started_messages(self._events(env, sup)) == ["Watcher started on test-host"]

        shutil.rmtree(env.watch_dir)
        with caplog.at_level(logging.INFO, logger="data_hub_watcher.runtime"):
            self._tick(sup)

        assert sup.rt is None
        reason = sup.waiting_reason
        assert reason is not None and reason.startswith("watch_directory not found")
        # The old runtime is stopped for good, not left running next to the waiting loop.
        assert old_rt.heartbeat._thread is not None and not old_rt.heartbeat._thread.is_alive()
        assert old_rt.monitor._checker_thread is not None
        assert not old_rt.monitor._checker_thread.is_alive()
        assert not old_rt.state_db._connections
        # The heartbeat now says `waiting`, with the reason, and the watcher never "stopped".
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "waiting"
        assert payload["status_reason"] == reason
        statuses = [c.args[1]["status"] for c in env.client.send_heartbeat.call_args_list]
        assert "stopped" not in statuses
        # One error event for the move, and no second `watcher_started` (or a stop event).
        events = self._events(env, sup)
        assert self._started_messages(events) == ["Watcher started on test-host"]
        assert self._unavailable_reasons(events) == [reason]
        assert EventType.WATCHER_STOPPED.value not in [e["event_type"] for e in events]
        # One warning, which names the reason.
        warnings = [
            r.getMessage()
            for r in caplog.records
            if r.name == "data_hub_watcher.runtime" and r.levelno >= logging.WARNING
        ]
        assert len(warnings) == 1
        assert reason in warnings[0]

    def test_a_tick_with_the_folder_there_changes_nothing(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        assert rt is not None

        self._tick(sup)

        assert sup.rt is rt
        assert sup.waiting_reason is None
        assert self._started_messages(self._events(env, sup)) == ["Watcher started on test-host"]

    @pytest.mark.usefixtures("polling_observer")
    def test_it_resumes_when_the_folder_is_back_and_waits_again_when_it_goes_again(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.rt is None

        # Still gone: a tick of the waiting heartbeat changes nothing.
        self._waiting_tick(sup)
        assert sup.rt is None and sup.waiting_reason is not None

        env.watch_dir.mkdir()
        self._waiting_tick(sup)

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        assert sup.waiting_reason is None
        assert new_rt.heartbeat._thread is not None and new_rt.heartbeat._thread.is_alive()
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "watching"
        # The new runtime watches the new folder: a file written to it is picked up.
        (env.watch_dir / "RUN002_new.csv").write_text("a,b\n1,2\n")
        _wait_until(lambda: _is_pending(new_rt.monitor, "RUN002_new.csv"))
        events = self._events(env, sup)
        assert self._started_messages(events) == [
            "Watcher started on test-host",
            "Watcher resumed on test-host",
        ]

        # It can happen again, and reports the new stretch of waiting once more.
        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.rt is None and sup.waiting_reason is not None
        events = self._events(env, sup)
        assert len(self._unavailable_reasons(events)) == 2
        assert len(self._started_messages(events)) == 2

    def test_the_check_runs_on_the_poll_thread_when_the_heartbeat_ticks(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A real heartbeat thread, ticking every second: its tick must only ask for the
        # check. The decision, the teardown and the move are the `poll` thread's, and the
        # look at the folder runs on a thread of its own (see `FolderProbe`), never on the
        # heartbeat's.
        monkeypatch.setenv("DATA_HUB_WATCHER_HEARTBEAT_INTERVAL_SECONDS", "1")
        looked_on: list[threading.Thread] = []
        torn_down_on: list[threading.Thread] = []
        real_problem = models.watch_directory_problem
        real_teardown = WatcherSupervisor._teardown_for_rebuild

        def spy(path: Path) -> str | None:
            looked_on.append(threading.current_thread())
            return real_problem(path)

        def teardown(self_: WatcherSupervisor, **kwargs: Any) -> bool:
            torn_down_on.append(threading.current_thread())
            return real_teardown(self_, **kwargs)

        monkeypatch.setattr(models, "watch_directory_problem", spy)
        monkeypatch.setattr(WatcherSupervisor, "_teardown_for_rebuild", teardown)
        sup = env.supervisor()
        sup.start()
        looked_on.clear()
        torn_down_on.clear()

        shutil.rmtree(env.watch_dir)
        deadline = time.monotonic() + 15
        while sup.waiting_reason is None:
            assert time.monotonic() < deadline, "the watcher never moved to waiting"
            sup.poll(timeout=0.5)

        assert looked_on
        assert not any(t.name == "heartbeat" for t in looked_on)
        assert torn_down_on == [threading.current_thread()]

    def test_a_delete_event_for_the_folder_itself_asks_for_a_check_at_once(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        handlers = _record_handlers(monkeypatch)
        sup = env.supervisor()
        sup.start()
        [handler] = handlers
        sup._folder_check_due.clear()
        shutil.rmtree(env.watch_dir)

        # No heartbeat tick: watchdog's report alone asks for the check.
        handler.on_deleted(DirDeletedEvent(str(env.watch_dir)))
        assert sup._folder_check_due.is_set()
        sup.poll(timeout=0)

        assert sup.rt is None
        assert sup.waiting_reason is not None
        assert sup.waiting_reason.startswith("watch_directory not found")

    def test_a_delete_inside_the_folder_asks_for_nothing(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        handlers = _record_handlers(monkeypatch)
        sup = env.supervisor()
        sup.start()
        [handler] = handlers
        sup._folder_check_due.clear()

        handler.on_deleted(FileDeletedEvent(str(env.watch_dir / "RUN001_sample.csv")))
        handler.on_deleted(DirDeletedEvent(str(env.watch_dir / "subfolder")))
        handler.on_moved(DirMovedEvent(str(env.watch_dir / "subfolder"), str(env.tmp_path / "x")))

        assert not sup._folder_check_due.is_set()
        rt = sup.rt
        assert rt is not None
        sup.poll(timeout=0)
        assert sup.rt is rt

    @pytest.mark.usefixtures("polling_observer")
    def test_a_file_monitor_that_stopped_watching_is_rebuilt(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        assert old_rt.monitor.is_watching()

        # Deleted and created again before the watcher looked: the folder is there, but
        # watchdog stopped watching the one that was deleted. The folder comes back only after
        # watchdog has stopped, so that it can't miss the deletion.
        shutil.rmtree(env.watch_dir)
        _wait_until(lambda: not old_rt.monitor.is_watching())
        env.watch_dir.mkdir()
        self._tick(sup)

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        assert sup.waiting_reason is None
        assert new_rt.monitor.is_watching()
        assert self._started_messages(self._events(env, sup)) == [
            "Watcher started on test-host",
            "Watcher resumed on test-host",
        ]

    def test_uploads_get_a_short_wait_and_start_again_when_the_folder_is_back(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # An auto-mode upload an earlier start never finished, so the runtime's upload
        # worker sends it as soon as it starts.
        big = env.watch_dir / "RUN009_big.csv"
        content = bytes(i % 251 for i in range(self.PART_SIZE * self.PART_COUNT))
        big.write_bytes(content)
        cfg = env.write_config(_cfg(env.watch_dir))
        state = env.state()
        try:
            state.record_report(
                "RUN009", [], new_run=False, pending_relative_paths=["RUN009_big.csv"]
            )
        finally:
            state.close()

        upload_numbers = itertools.count(1)

        def presign(*args: Any, **kwargs: Any) -> PresignedUploadResponse:
            return PresignedUploadResponse(
                upload_type="multipart",
                upload_id=f"upload-{next(upload_numbers)}",
                part_size=self.PART_SIZE,
                part_count=self.PART_COUNT,
                s3_bucket="test-bucket",
                s3_key="test-instrument/RUN009/RUN009_big.csv",
                file_id=9,
                expires_in=900,
                already_uploaded=False,
            )

        def part_urls(file_id: int, upload_id: str, numbers: list[int]) -> Any:
            return MultipartPartUrlsResponse(
                expires_in=900,
                parts=[
                    MultipartPartUrl(
                        part_number=n, upload_url=f"https://s3.example/{upload_id}/{n}"
                    )
                    for n in numbers
                ],
            )

        env.client.request_upload_url.side_effect = presign
        env.client.get_part_urls.side_effect = part_urls

        # While `slow` is set, a part sends nothing and ends only when it is cut off. The
        # limit lets a runtime that never cuts it off fail the test instead of hanging.
        slow = threading.Event()
        slow.set()
        lock = threading.Lock()
        sending: collections.Counter[str] = collections.Counter()

        def put(session: Any, url: str, *, data: Any, **kwargs: Any) -> MagicMock:
            upload_id = url.split("/")[-2]
            with lock:
                sending[upload_id] += 1
            try:
                give_up_at = time.monotonic() + 30
                while slow.is_set() and time.monotonic() < give_up_at:
                    # Reads nothing, and raises once the upload is cut off.
                    data.read(0)
                    time.sleep(0.01)
                data.read()
            finally:
                with lock:
                    sending[upload_id] -= 1
            response = MagicMock()
            response.headers = {"ETag": f'"{url}"'}
            return response

        monkeypatch.setattr(requests.Session, "put", put)
        # The wait for a runtime whose folder is gone is its own, shorter limit. The one
        # for a config rebuild stays at its default, so reaching for it would hang.
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_DRAIN_TIMEOUT_SECONDS", 0.2)
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 600)

        sup = env.supervisor(cfg)
        sup.start()
        # All four parts are sending at once, within upload_parallelism (4).
        _wait_until(lambda: sending["upload-1"] == self.PART_COUNT)

        # The parts hold the file open, so removing the folder works on POSIX, where an
        # open file can be deleted.
        shutil.rmtree(env.watch_dir)
        self._tick(sup)

        assert sup.rt is None and sup.waiting_reason is not None
        # The parts were cut off, not waited for: they would finish and complete the
        # upload if the move waited as long as a config rebuild does.
        with lock:
            assert sending["upload-1"] == 0
        assert env.client.complete_multipart_upload.call_args_list == []

        slow.clear()
        env.watch_dir.mkdir()
        big.write_bytes(content)
        self._waiting_tick(sup)
        assert sup.rt is not None

        # The interrupted file kept its pending_uploads row, so the new runtime sends it
        # again from the start and finishes it.
        def pending() -> list[str]:
            state = env.state()
            try:
                return [p.relative_path for p in state.pending_uploads()]
            finally:
                state.close()

        _wait_until(lambda: pending() == [])
        [complete] = env.client.complete_multipart_upload.call_args_list
        assert complete.args[1] == "upload-2"
        events = self._events(env, sup)
        assert EventType.UPLOAD_FAILED.value not in [e["event_type"] for e in events]

    def test_a_stop_after_the_move_is_a_clean_stop(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.waiting_reason is not None
        env.client.send_heartbeat.reset_mock()

        sup.stop(stopped_message="Watcher stopped by user", operator_stop=True)

        assert env.client.send_heartbeat.call_args.args[1]["status"] == "stopped"
        stopped = [
            e
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
            if e["event_type"] == EventType.WATCHER_STOPPED.value
        ]
        assert [e["message"] for e in stopped] == ["Watcher stopped by user"]

    # ------------------------------------------------------------------
    # The look at the folder can't hang the poll thread
    # ------------------------------------------------------------------

    def test_a_look_at_a_hung_share_does_not_hold_the_poll_thread(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, dead_share: _DeadShare
    ) -> None:
        sup = env.supervisor()
        sup.start()
        dead_share.install(monkeypatch)
        # Shortened only now: the look at start-up has to answer, on a slow machine too.
        sup._probe._timeout = 0.2

        started = time.monotonic()
        self._tick(sup)

        # The check gave up on the stat after 0.2 s, twice (the confirmation too), where an
        # unbounded one would still be waiting for the 30 s the share hangs for.
        assert time.monotonic() - started < 20
        assert sup.rt is None
        reason = f"watch_directory not responding: {env.watch_dir}"
        assert sup.waiting_reason == reason
        # Both looks waited for the same blocked thread: a share that stays hung costs one
        # thread, not one for each look.
        _wait_until(lambda: len(dead_share.calls) == 1)
        events = self._events(env, sup)
        assert self._unavailable_reasons(events) == [reason]
        assert self._started_messages(events) == ["Watcher started on test-host"]

    def test_the_waiting_states_look_is_bounded_too(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, dead_share: _DeadShare
    ) -> None:
        sup = env.supervisor()
        sup.start()
        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        dead_share.install(monkeypatch)
        # Shortened only now: the looks above have to answer.
        sup._probe._timeout = 0.2

        started = time.monotonic()
        self._waiting_tick(sup)

        assert time.monotonic() - started < 20
        # Still waiting, now for another reason, which the heartbeat says too.
        reason = f"watch_directory not responding: {env.watch_dir}"
        assert sup.waiting_reason == reason
        assert sup._waiting is not None
        payload = sup._waiting.heartbeat._build_payload("waiting")
        assert payload["status_reason"] == reason
        assert self._unavailable_reasons(self._events(env, sup))[-1] == reason

    def test_a_stop_during_the_wait_before_the_second_look_is_seen_at_once(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(runtime, "FOLDER_CONFIRM_DELAY_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        shutil.rmtree(env.watch_dir)
        sup._request_folder_check()
        polling = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
        confirming = _signal_on_call(monkeypatch, sup._stop_requested, "wait")

        polling.start()
        assert confirming.wait(10), "the check never waited to look again"
        assert polling.is_alive(), "the check should be waiting to look again"
        sup.request_stop()
        polling.join(10)

        assert not polling.is_alive()
        # The stop is the caller's to carry out: nothing was moved or torn down.
        assert sup.rt is rt and sup.waiting_reason is None

    def test_a_stop_during_a_hung_look_is_seen_within_a_second(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, dead_share: _DeadShare
    ) -> None:
        # A limit far past the test, so that the stop is what ends the wait.
        monkeypatch.setattr(runtime, "FOLDER_PROBE_TIMEOUT_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        dead_share.install(monkeypatch)
        sup._request_folder_check()
        polling = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
        polling.start()
        _wait_until(lambda: len(dead_share.calls) == 1)

        sup.request_stop()
        polling.join(10)

        assert not polling.is_alive()
        # The stop is the caller's to carry out: nothing was moved or torn down.
        assert sup.rt is rt and sup.waiting_reason is None

    def test_a_stop_during_the_second_look_is_seen_within_a_second(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(runtime, "FOLDER_PROBE_TIMEOUT_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        looks: list[Path] = []
        release = threading.Event()

        def look(path: Path) -> str | None:
            looks.append(path)
            if len(looks) == 1:
                return f"watch_directory not found: {path}"
            # The confirming look hangs.
            release.wait(30)
            return None

        monkeypatch.setattr(models, "watch_directory_problem", look)
        sup._request_folder_check()
        polling = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
        try:
            polling.start()
            _wait_until(lambda: len(looks) == 2)

            sup.request_stop()
            polling.join(10)

            assert not polling.is_alive()
            assert sup.rt is rt and sup.waiting_reason is None
        finally:
            release.set()

    def test_a_stop_that_arrives_with_the_second_look_does_not_start_the_move(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        looks: list[Path] = []

        def look(path: Path) -> str | None:
            looks.append(path)
            if len(looks) == 2:
                sup.request_stop()
            return f"watch_directory not found: {path}"

        monkeypatch.setattr(models, "watch_directory_problem", look)
        sup._request_folder_check()

        sup.poll(timeout=0)

        # Both looks found the folder gone, and the stop came with the second. A stop is
        # `stop`'s to carry out, with the runtime it has: a move would only hold it up.
        assert len(looks) == 2
        assert sup.rt is rt and sup.waiting_reason is None
        # Nothing of it was touched: no upload was told to stop, no thread was ended.
        assert rt is not None
        assert not rt.uploader._stop_requested()
        assert rt.upload_worker is not None and not rt.upload_worker.has_exited()
        assert not rt.monitor.has_exited() and not rt.heartbeat.has_exited()

    def test_a_stop_during_the_move_is_seen_within_a_second_and_the_stop_that_follows_is_clean(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg, sending, share_answers = self._an_upload_blocked_on_the_share(env, monkeypatch)
        # Waits that would run for as long as the test is allowed to, if a stop didn't end them.
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_DRAIN_TIMEOUT_SECONDS", 30)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 30)
        sup = env.supervisor(cfg)
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        try:
            assert sending.wait(10), "the upload never started"
            shutil.rmtree(env.watch_dir)
            sup._request_folder_check()
            moving = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
            draining = _signal_on_call(monkeypatch, old_rt.upload_worker, "stop")
            moving.start()
            assert draining.wait(10), "the move never waited for the upload"
            assert moving.is_alive(), "the move should be waiting for the upload"

            sup.request_stop()
            moving.join(10)

            assert not moving.is_alive()
            # The runtime is left to `stop`: nothing was parked, and nothing was entered.
            assert sup.rt is old_rt
            assert sup.waiting_reason is None and sup._cut_off == []

            share_answers.set()
            env.client.send_heartbeat.reset_mock()
            sup.stop(stopped_message="Watcher stopped by user", operator_stop=True)

            assert env.client.send_heartbeat.call_args.args[1]["status"] == "stopped"
            stopped = [
                e["message"]
                for c in env.client.send_events.call_args_list
                for e in c.args[1]
                if e["event_type"] == EventType.WATCHER_STOPPED.value
            ]
            assert stopped == ["Watcher stopped by user"]
        finally:
            share_answers.set()

    def test_the_wait_for_the_heartbeat_tick_ends_on_a_stop_too(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        real_stop_loop = HeartbeatLoop.stop_loop
        ticking = threading.Event()

        def stop_loop(self_: HeartbeatLoop, *, join_timeout: float | None = None) -> bool:
            # A tick that does not end: the loop is told to stop, and the thread says it is
            # still there.
            ticking.set()
            real_stop_loop(self_, join_timeout=join_timeout)
            return False

        monkeypatch.setattr(HeartbeatLoop, "stop_loop", stop_loop)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 30)
        shutil.rmtree(env.watch_dir)
        sup._request_folder_check()
        moving = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
        moving.start()
        assert ticking.wait(10), "the move never waited for the tick"
        assert moving.is_alive(), "the move should be waiting for the tick"

        sup.request_stop()
        moving.join(10)

        assert not moving.is_alive()
        assert sup.rt is old_rt and sup.waiting_reason is None

    def test_an_upload_threads_look_at_the_folder_ends_on_a_stop(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, dead_share: _DeadShare
    ) -> None:
        monkeypatch.setattr(runtime, "FOLDER_PROBE_TIMEOUT_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        assert rt is not None
        dead_share.install(monkeypatch)
        ask = rt.uploader._watch_folder_unavailable
        assert ask is not None
        answers: list[bool] = []
        asking = threading.Thread(target=lambda: answers.append(ask()), daemon=True)
        asking.start()
        _wait_until(lambda: len(dead_share.calls) == 1)

        rt.uploader.request_stop()
        asking.join(10)

        # A stop isn't a missing file: the answer is the one for a folder that is gone, and
        # it came without waiting for the share.
        assert not asking.is_alive()
        assert answers == [True]

    # ------------------------------------------------------------------
    # A runtime whose threads can't be cut off doesn't hold the move
    # ------------------------------------------------------------------

    def _an_upload_blocked_on_the_share(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> tuple[RunningConfig, threading.Event, threading.Event]:
        """A config whose first runtime starts an upload that blocks like a read of a hung share.

        An auto-mode upload an earlier start never finished, so the runtime's upload worker
        starts sending it as soon as it starts. Returns the config, an event that is set once
        the upload is sending, and one that makes the share answer: the PUT then fails. The PUT
        ignores the cut-off, which only a read that returns can see.
        """
        (env.watch_dir / "RUN009_big.csv").write_bytes(b"x" * 256)
        cfg = env.write_config(_cfg(env.watch_dir))
        state = env.state()
        try:
            state.record_report(
                "RUN009", [], new_run=False, pending_relative_paths=["RUN009_big.csv"]
            )
        finally:
            state.close()
        env.client.request_upload_url.return_value = PresignedUploadResponse(
            upload_url="https://s3.example/RUN009_big.csv",
            s3_bucket="test-bucket",
            s3_key="test-instrument/RUN009/RUN009_big.csv",
            file_id=9,
            expires_in=900,
            already_uploaded=False,
        )
        sending = threading.Event()
        share_answers = threading.Event()

        def put(session: Any, url: str, *, data: Any, **kwargs: Any) -> MagicMock:
            sending.set()
            share_answers.wait(30)
            raise OSError("the share went away")

        monkeypatch.setattr(requests.Session, "put", put)
        return cfg, sending, share_answers

    def test_threads_blocked_on_the_share_do_not_hold_the_move_or_let_a_new_runtime_start(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        cfg, sending, share_answers = self._an_upload_blocked_on_the_share(env, monkeypatch)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_DRAIN_TIMEOUT_SECONDS", 0.2)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 0.3)
        sup = env.supervisor(cfg)
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        try:
            assert sending.wait(10), "the upload never started"
            shutil.rmtree(env.watch_dir)

            started = time.monotonic()
            with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
                self._tick(sup)

            # The drain, then the wait after the cut-off, 0.2 s and 0.3 s here. Not for as
            # long as the share takes.
            assert time.monotonic() - started < 10
            assert sup.rt is None
            assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
            # What is left behind is the upload threads, and the log says so.
            assert "the upload threads of the old runtime to exit" in caplog.text
            assert "heartbeat tick" not in caplog.text
            # The runtime's upload thread is still blocked, so its state DB stays open.
            assert [c.rt for c in sup._cut_off] == [old_rt]
            assert old_rt.state_db._connections

            # The folder is back, but the new runtime waits for the old threads to end, and
            # the wait says so, in the heartbeat and in one error event, in place of the
            # "not found" it was entered with.
            env.watch_dir.mkdir()
            self._waiting_tick(sup)
            assert sup.rt is None and sup._waiting is not None
            assert [c.rt for c in sup._cut_off] == [old_rt]
            stuck = f"uploads stuck on {env.watch_dir} have not ended"
            assert sup.waiting_reason == stuck
            assert sup._waiting.heartbeat._build_payload("waiting")["status_reason"] == stuck
            reasons = self._unavailable_reasons(self._events(env, sup))
            assert len(reasons) == 2
            assert "not found" in reasons[0] and reasons[1] == stuck
            # Ticks that find nothing new say nothing new.
            self._waiting_tick(sup)
            assert self._unavailable_reasons(self._events(env, sup)) == reasons

            share_answers.set()
            worker = old_rt.upload_worker
            assert worker is not None and worker._thread is not None
            worker._thread.join(10)
            assert not worker._thread.is_alive()
            self._waiting_tick(sup)

            new_rt = sup.rt
            assert new_rt is not None and new_rt is not old_rt
            assert sup._cut_off == []
            assert not old_rt.state_db._connections
        finally:
            share_answers.set()

    @pytest.fixture
    def stuck_threads(self) -> Iterator[list[threading.Event]]:
        """The events that let the threads `_leave_a_thread_behind` starts end, set at the end."""
        events: list[threading.Event] = []
        yield events
        for event in events:
            event.set()

    @staticmethod
    def _leave_a_thread_behind(
        sup: WatcherSupervisor, stuck_threads: list[threading.Event]
    ) -> tuple[WatcherRuntime, threading.Event]:
        """Make the running runtime one that the move to waiting left behind.

        It has an upload thread that stays blocked until the returned event is set, and its
        monitor and heartbeat have stopped, as the move stops them before it gives up. The
        supervisor is left in the waiting state, as after the move.
        """
        rt = sup.rt
        assert rt is not None and rt.upload_worker is not None and rt.local_deletion is not None
        rt.heartbeat.stop_loop()
        rt.local_deletion.stop()
        rt.monitor.stop()
        rt.upload_worker.stop()
        blocked = threading.Event()
        stuck_threads.append(blocked)
        thread = threading.Thread(target=lambda: blocked.wait(30), daemon=True)
        thread.start()
        rt.upload_worker._thread = thread
        sup.rt = None
        sup._cut_off.append(runtime._CutOffRuntime(rt, _instrument(sup).watch_directory))
        sup._enter_waiting("watch_directory not found: x", started_message=None)
        return rt, blocked

    def test_a_config_rebuild_waits_for_the_threads_that_a_move_left_behind(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, stuck_threads: list[threading.Event]
    ) -> None:
        sup = env.supervisor()
        sup.start()
        rt, blocked = self._leave_a_thread_behind(sup, stuck_threads)
        assert rt.upload_worker is not None and rt.upload_worker._thread is not None
        old_thread = rt.upload_worker._thread
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        real_wait = sup._stop_requested.wait

        def wait(timeout: float | None = None) -> bool:
            # The old thread ends only once the rebuild is waiting for it.
            blocked.set()
            return real_wait(timeout)

        monkeypatch.setattr(sup._stop_requested, "wait", wait)
        real_build = runtime.build_runtime
        old_thread_alive_at_build: list[bool] = []

        def build(**kwargs: Any) -> Any:
            old_thread_alive_at_build.append(old_thread.is_alive())
            return real_build(**kwargs)

        monkeypatch.setattr(runtime, "build_runtime", build)

        _deliver(sup, 2)

        # The config rebuild kept to the rule that no runtime starts next to an old upload
        # thread of the same folder: it waited for it.
        assert old_thread_alive_at_build == [False]
        assert sup._cut_off == []
        assert sup.rt is not None and sup.applied_revision == 2

    def test_a_config_rebuild_gives_up_waiting_and_starts_when_the_thread_ends(
        self,
        env: _Env,
        monkeypatch: pytest.MonkeyPatch,
        stuck_threads: list[threading.Event],
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 0.6)
        sup = env.supervisor()
        sup.start()
        rt, blocked = self._leave_a_thread_behind(sup, stuck_threads)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        started = time.monotonic()
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            _deliver(sup, 2)

        # The wait was bounded. The config is applied, and saved, and the start waits, with
        # a reason that says what for, until the thread has ended.
        assert 0.5 <= time.monotonic() - started < 10
        assert sup.applied_revision == 2
        assert env.saved_instrument()["file_patterns"] == ["*.csv", "*.txt"]
        assert sup.rt is None
        stuck = f"uploads stuck on {_instrument(sup).watch_directory} have not ended"
        assert sup.waiting_reason == stuck
        assert "The new config starts once they have exited" in caplog.text

        blocked.set()
        worker = rt.upload_worker
        assert worker is not None and worker._thread is not None
        worker._thread.join(10)
        self._waiting_tick(sup)

        assert sup._cut_off == []
        assert sup.rt is not None and sup.waiting_reason is None
        assert sup.rt.monitor._patterns == ["*.csv", "*.txt"]

    def test_a_config_change_to_another_folder_does_not_wait_for_the_threads_left_behind(
        self,
        env: _Env,
        monkeypatch: pytest.MonkeyPatch,
        stuck_threads: list[threading.Event],
    ) -> None:
        # Where a wait would run for this long.
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        rt, blocked = self._leave_a_thread_behind(sup, stuck_threads)
        other = env.tmp_path / "other"
        other.mkdir()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(other, file_patterns=["*.csv", "*.txt"])
        )

        _deliver(sup, 2)

        # Those threads can't touch the other folder, so the new runtime starts at once, and
        # the old one stays parked, with its state DB open, until its threads have exited.
        assert rt.upload_worker is not None and rt.upload_worker._thread is not None
        assert rt.upload_worker._thread.is_alive()
        new_rt = sup.rt
        assert new_rt is not None and new_rt is not rt
        assert sup.waiting_reason is None
        assert [c.rt for c in sup._cut_off] == [rt]
        assert rt.state_db._connections

        blocked.set()
        worker = rt.upload_worker
        assert worker is not None and worker._thread is not None
        worker._thread.join(10)
        self._tick(sup)

        assert sup._cut_off == []
        assert not rt.state_db._connections

    def test_a_stop_ends_the_wait_for_the_threads_left_behind(
        self,
        env: _Env,
        monkeypatch: pytest.MonkeyPatch,
        stuck_threads: list[threading.Event],
    ) -> None:
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 30)
        sup = env.supervisor()
        sup.start()
        self._leave_a_thread_behind(sup, stuck_threads)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        sup._on_heartbeat_revision(2)
        applying = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
        waiting = _signal_on_call(monkeypatch, sup._stop_requested, "wait")
        applying.start()
        assert waiting.wait(10), "the change never waited for the thread"
        assert applying.is_alive(), "the change should be waiting for the thread"

        sup.request_stop()
        applying.join(10)

        assert not applying.is_alive()

    def test_the_wait_for_the_threads_left_behind_logs_at_an_interval_and_no_faster(
        self,
        env: _Env,
        monkeypatch: pytest.MonkeyPatch,
        stuck_threads: list[threading.Event],
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 1.5)
        monkeypatch.setattr(runtime, "_CUT_OFF_LOG_INTERVAL_SECONDS", 0.5)
        sup = env.supervisor()
        sup.start()
        self._leave_a_thread_behind(sup, stuck_threads)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        # A clock that only the wait moves on, by the step it asks for.
        now = [1000.0]

        def wait(timeout: float) -> bool:
            now[0] += timeout
            return sup._stop_requested.is_set()

        fake_time = SimpleNamespace(monotonic=lambda: now[0], time=time.time, sleep=time.sleep)
        monkeypatch.setattr(runtime, "time", fake_time)
        monkeypatch.setattr(sup._stop_requested, "wait", wait)
        caplog.clear()

        with caplog.at_level(logging.INFO, logger="data_hub_watcher"):
            _deliver(sup, 2)

        messages = [r.getMessage() for r in caplog.records]
        waiting = [m for m in messages if "Still waiting for threads of uploads" in m]
        # One line each interval (at 0.5 s and 1 s of the 1.5 s), not one at every 0.25 s
        # step, and none of the monitor's own "stopped" line.
        assert len(waiting) == 2
        assert not [m for m in messages if m == "FileMonitor stopped"]

    def test_asking_whether_the_threads_have_exited_logs_nothing(
        self,
        env: _Env,
        stuck_threads: list[threading.Event],
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        sup = env.supervisor()
        sup.start()
        # The checker exited and a worker thread is still there: the case that logged the
        # monitor's "stopped" line at every ask.
        self._leave_a_thread_behind(sup, stuck_threads)
        caplog.clear()

        with caplog.at_level(logging.DEBUG, logger="data_hub_watcher"):
            for _ in range(20):
                sup._reap_cut_off()

        assert caplog.records == []
        assert len(sup._cut_off) == 1

    def test_while_waiting_for_the_threads_the_reason_says_so_and_goes_back_when_they_end(
        self,
        env: _Env,
        stuck_threads: list[threading.Event],
    ) -> None:
        sup = env.supervisor()
        sup.start()
        rt, blocked = self._leave_a_thread_behind(sup, stuck_threads)
        stuck = f"uploads stuck on {_instrument(sup).watch_directory} have not ended"

        # The folder is there, so what the wait is for is the threads, and not "not found".
        self._waiting_tick(sup)
        assert sup.waiting_reason == stuck
        assert sup._waiting is not None
        assert sup._waiting.heartbeat._build_payload("waiting")["status_reason"] == stuck

        blocked.set()
        worker = rt.upload_worker
        assert worker is not None and worker._thread is not None
        worker._thread.join(10)
        self._waiting_tick(sup)

        assert sup.rt is not None and sup.waiting_reason is None

    # ------------------------------------------------------------------
    # Pending uploads in the window before the move
    # ------------------------------------------------------------------

    def test_a_pending_upload_is_kept_while_its_folder_is_gone_before_the_move(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        assert rt is not None
        state = env.state()
        try:
            state.record_report(
                "RUN010", [], new_run=False, pending_relative_paths=["RUN010_x.csv"]
            )
        finally:
            state.close()
        shutil.rmtree(env.watch_dir)
        sup._folder_check_due.clear()

        # What the upload worker does, in the time between the folder going and the check:
        # every file in it looks missing.
        rt.uploader.retry_pending_uploads()

        state = env.state()
        try:
            [pending] = state.pending_uploads()
            assert (pending.relative_path, pending.attempts) == ("RUN010_x.csv", 0)
        finally:
            state.close()
        events = self._events(env, sup)
        assert "pending_upload_missing" not in [
            (e.get("details") or {}).get("kind") for e in events
        ]
        # The uploader asked for the check, so the move doesn't wait for the next tick.
        assert sup._folder_check_due.is_set()
        sup.poll(timeout=0)
        assert sup.rt is None and sup.waiting_reason is not None

    # ------------------------------------------------------------------
    # A runtime that keeps going blind is not rebuilt at every check
    # ------------------------------------------------------------------

    def test_a_runtime_that_goes_blind_again_at_once_waits_on_the_backoff(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("DATA_HUB_WATCHER_HEARTBEAT_INTERVAL_SECONDS", "7")
        builds: list[int] = []
        real_build = runtime.build_runtime

        def counting_build(**kwargs: Any) -> Any:
            builds.append(1)
            return real_build(**kwargs)

        monkeypatch.setattr(runtime, "build_runtime", counting_build)
        sup = env.supervisor()
        sup.start()
        assert len(builds) == 1
        # An emitter that dies as soon as it starts, with the folder fine: watchdog stopped
        # watching, as on a share that `ReadDirectoryChangesW` doesn't support.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)

        # The first time, it is rebuilt, and the watcher says it resumed.
        self._tick(sup)
        assert len(builds) == 2 and sup.rt is not None
        assert self._started_messages(self._events(env, sup)) == [
            "Watcher started on test-host",
            "Watcher resumed on test-host",
        ]

        # Blind again straight away: it waits, with the reason, instead of rebuilding again.
        self._tick(sup)
        assert len(builds) == 2
        assert sup.rt is None
        reason = f"watch_directory can't be watched: {env.watch_dir}"
        assert sup.waiting_reason == reason
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "waiting" and payload["status_reason"] == reason
        # One error event, and nothing resumed.
        events = self._events(env, sup)
        assert self._unavailable_reasons(events) == [reason]
        assert len(self._started_messages(events)) == 2
        # The waiting state's backoff: one heartbeat interval after the first.
        assert 0 < sup._next_start_attempt - time.monotonic() <= 7

        # Ticks inside the backoff rebuild nothing.
        self._waiting_tick(sup)
        self._waiting_tick(sup)
        assert len(builds) == 2 and sup.rt is None

        # Once it has passed the runtime starts again, goes blind again, and the next wait is
        # twice as long.
        sup._next_start_attempt = 0.0
        self._waiting_tick(sup)
        assert len(builds) == 3 and sup.rt is not None
        self._tick(sup)
        assert sup.rt is None
        assert 7 < sup._next_start_attempt - time.monotonic() <= 14
        assert len(builds) == 3

    def test_a_runtime_that_watched_for_a_while_is_rebuilt_again_when_it_goes_blind(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        builds: list[int] = []
        real_build = runtime.build_runtime
        monkeypatch.setattr(
            runtime,
            "build_runtime",
            lambda **kwargs: builds.append(1) or real_build(**kwargs),
        )
        sup = env.supervisor()
        sup.start()
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)
        self._tick(sup)
        assert len(builds) == 2 and sup._blind_rebuilds == 1

        # The rebuilt runtime watches without trouble for longer than the window.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        sup._watching_since -= MONITOR_RESTART_WINDOW_SECONDS
        self._tick(sup)
        assert sup._blind_rebuilds == 0

        # So the next time it goes blind it is rebuilt, not made to wait.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)
        self._tick(sup)
        assert len(builds) == 3
        assert sup.rt is not None and sup.waiting_reason is None

    def test_a_folder_that_went_away_starts_the_count_again(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)
        self._tick(sup)
        assert sup._blind_rebuilds == 1

        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        assert sup._blind_rebuilds == 0

    # ------------------------------------------------------------------
    # A folder that was replaced, or mounted over, is not the one being watched
    # ------------------------------------------------------------------

    def test_a_folder_that_was_renamed_and_made_again_is_rebuilt(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # watchdog 6.0.0's inotify emitter ignores IN_MOVE_SELF, so after `mv data data.old
        # && mkdir data` it goes on watching the renamed folder and nothing says so. Here
        # the emitter is alive in every case, so only the folder's identity can tell.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None and sup._watch_identity is not None

        env.watch_dir.rename(env.tmp_path / "data.old")
        env.watch_dir.mkdir()
        self._tick(sup)

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        assert sup.waiting_reason is None
        # The new runtime is on the new folder.
        assert sup._watch_identity == (env.watch_dir.stat().st_dev, env.watch_dir.stat().st_ino)
        assert self._started_messages(self._events(env, sup)) == [
            "Watcher started on test-host",
            "Watcher resumed on test-host",
        ]

    def test_a_folder_that_is_unchanged_is_left_alone(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt

        self._tick(sup)
        self._tick(sup)

        assert sup.rt is rt

    def test_an_inode_number_of_zero_is_not_told_apart_from_another_folder(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Some SMB servers report 0 for every file, so a replaced folder looks the same.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        monkeypatch.setattr(
            folder_probe,
            "os",
            SimpleNamespace(stat=lambda _p: SimpleNamespace(st_dev=7, st_ino=0)),
        )
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        assert sup._watch_identity is None

        env.watch_dir.rename(env.tmp_path / "data.old")
        env.watch_dir.mkdir()
        self._tick(sup)

        assert sup.rt is rt and sup.waiting_reason is None

    @staticmethod
    def _an_identity_that_changes_at_every_look(monkeypatch: pytest.MonkeyPatch) -> None:
        """A filesystem whose inode numbers change between calls, with watchdog still watching."""
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        numbers = itertools.count(1000)
        monkeypatch.setattr(
            folder_probe,
            "os",
            SimpleNamespace(stat=lambda _p: SimpleNamespace(st_dev=7, st_ino=next(numbers))),
        )

    @pytest.mark.usefixtures("polling_observer")
    def test_an_identity_that_changes_every_time_keeps_the_runtime_watching(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        # FUSE mounts without `use_ino` and SMB or virtual drives without persistent file IDs
        # give a folder a new number at every look. watchdog watches the folder all the
        # while, so the watcher must not stop watching it live.
        self._an_identity_that_changes_at_every_look(monkeypatch)
        sup = env.supervisor()
        sup.start()
        first_rt = sup.rt

        # The first mismatch rebuilds the runtime once, naming both identities.
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            self._tick(sup)
        rebuilt = sup.rt
        assert rebuilt is not None and rebuilt is not first_rt
        assert "(it was device 7 inode 1000, it is now device 7 inode 1001)" in caplog.text

        # The second one, within the window, stops the comparing. The runtime stays, and the
        # watcher is not waiting and not backing off.
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            self._tick(sup)
        assert sup.rt is rebuilt
        assert sup.waiting_reason is None
        assert sup._watch_identity is None and sup._identity_untrusted
        assert "(it was device 7 inode 1002, it is now device 7 inode 1003)" in caplog.text
        assert "stops comparing it" in caplog.text

        # Nothing more is rebuilt or logged at later checks, and the runtime still watches.
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            for _ in range(3):
                self._tick(sup)
        assert sup.rt is rebuilt
        assert caplog.records == []
        assert sup._next_start_attempt == 0.0
        (env.watch_dir / "RUN002_new.csv").write_text("a,b\n1,2\n")
        _wait_until(lambda: _is_pending(rebuilt.monitor, "RUN002_new.csv"))
        # One rebuild is all it cost: two starts, a resumed message, and no error event.
        events = self._events(env, sup)
        assert self._started_messages(events) == [
            "Watcher started on test-host",
            "Watcher resumed on test-host",
        ]
        assert self._unavailable_reasons(events) == []

    def test_a_config_change_compares_the_identity_again(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        self._an_identity_that_changes_at_every_look(monkeypatch)
        sup = env.supervisor()
        sup.start()
        self._tick(sup)
        self._tick(sup)
        assert sup._identity_untrusted and sup._watch_identity is None

        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        _deliver(sup, 2)

        assert not sup._identity_untrusted
        assert sup.rt is not None and sup._watch_identity is not None

    def test_the_identity_stays_given_up_when_the_folder_goes_away_and_comes_back(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Until a config change or a restart: the next runtime doesn't compare it either.
        self._an_identity_that_changes_at_every_look(monkeypatch)
        sup = env.supervisor()
        sup.start()
        self._tick(sup)
        self._tick(sup)
        assert sup._identity_untrusted

        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        assert sup.rt is None and sup.waiting_reason is not None
        env.watch_dir.mkdir()
        self._waiting_tick(sup)

        resumed = sup.rt
        assert resumed is not None
        assert sup._identity_untrusted and sup._watch_identity is None
        self._tick(sup)
        self._tick(sup)
        assert sup.rt is resumed

    def test_an_identity_that_changed_while_the_monitor_is_blind_still_waits(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The wait for a folder that "can't be watched" is for a monitor that has stopped
        # watching. It doesn't matter that the identity changes too.
        numbers = itertools.count(1000)
        monkeypatch.setattr(
            folder_probe,
            "os",
            SimpleNamespace(stat=lambda _p: SimpleNamespace(st_dev=7, st_ino=next(numbers))),
        )
        sup = env.supervisor()
        sup.start()
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)

        self._tick(sup)
        assert sup.rt is not None
        self._tick(sup)

        assert sup.rt is None
        assert sup.waiting_reason == f"watch_directory can't be watched: {env.watch_dir}"

    def test_a_folder_swapped_after_the_identity_was_given_up_is_not_noticed(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # What stopping the comparison costs, and why it is only for a folder that has
        # shown it can't be compared: a real rename now goes unnoticed (until watchdog
        # or a restart says otherwise).
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        sup = env.supervisor()
        sup.start()
        sup._identity_untrusted = True
        sup._watch_identity = None
        rt = sup.rt

        env.watch_dir.rename(env.tmp_path / "data.old")
        env.watch_dir.mkdir()
        self._tick(sup)

        assert sup.rt is rt

    # ------------------------------------------------------------------
    # A rebuild for a folder that can't be seen is bounded like the move
    # ------------------------------------------------------------------

    def test_a_rebuild_for_another_folder_does_not_wait_for_uploads_blocked_on_the_old_one(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg, sending, share_answers = self._an_upload_blocked_on_the_share(env, monkeypatch)
        # Only the folder's identity can tell here.
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 0.2)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 0.3)
        sup = env.supervisor(cfg)
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        try:
            assert sending.wait(10), "the upload never started"
            # `umount -l` of a hung mount, or a failover: another folder is at the path now,
            # and the upload thread is still blocked on the old one.
            env.watch_dir.rename(env.tmp_path / "data.old")
            env.watch_dir.mkdir()

            started = time.monotonic()
            self._tick(sup)

            # The drain and the wait after the cut-off, 0.2 s and 0.3 s here, and no more.
            assert time.monotonic() - started < 10
            assert [c.rt for c in sup._cut_off] == [old_rt]
            # The runtime that follows waits for those threads, as after the move, and says so.
            assert sup.rt is None
            assert sup.waiting_reason == (
                f"uploads stuck on {_instrument(sup).watch_directory} have not ended"
            )
            # Nothing resumed, so no second start event.
            assert self._started_messages(self._events(env, sup)) == [
                "Watcher started on test-host"
            ]

            share_answers.set()
            worker = old_rt.upload_worker
            assert worker is not None and worker._thread is not None
            worker._thread.join(10)
            self._waiting_tick(sup)

            assert sup.rt is not None and sup._cut_off == []
            assert self._started_messages(self._events(env, sup)) == [
                "Watcher started on test-host",
                "Watcher resumed on test-host",
            ]
        finally:
            share_answers.set()

    def test_a_stop_during_a_rebuild_for_another_folder_is_seen_within_a_second(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg, sending, share_answers = self._an_upload_blocked_on_the_share(env, monkeypatch)
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: True)
        # The drain would run for 30 s, and the wait after the cut-off for another 30.
        monkeypatch.setattr(runtime, "CONFIG_APPLY_DRAIN_TIMEOUT_SECONDS", 30)
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 30)
        sup = env.supervisor(cfg)
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        try:
            assert sending.wait(10), "the upload never started"
            env.watch_dir.rename(env.tmp_path / "data.old")
            env.watch_dir.mkdir()
            sup._request_folder_check()
            rebuilding = threading.Thread(target=lambda: sup.poll(timeout=0), daemon=True)
            draining = _signal_on_call(monkeypatch, old_rt.upload_worker, "stop")
            rebuilding.start()
            assert draining.wait(10), "the rebuild never waited for the upload"
            assert rebuilding.is_alive(), "the rebuild should be waiting for the upload"

            sup.request_stop()
            rebuilding.join(10)

            assert not rebuilding.is_alive()
            assert sup.rt is old_rt and sup.waiting_reason is None and sup._cut_off == []
        finally:
            share_answers.set()

    def test_the_move_says_what_it_left_behind(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        monkeypatch.setattr(runtime, "WATCH_FOLDER_GONE_JOIN_SECONDS", 0.3)
        real_stop_loop = HeartbeatLoop.stop_loop

        def stop_loop(self_: HeartbeatLoop, *, join_timeout: float | None = None) -> bool:
            real_stop_loop(self_, join_timeout=join_timeout)
            return False

        monkeypatch.setattr(HeartbeatLoop, "stop_loop", stop_loop)
        sup = env.supervisor()
        sup.start()
        shutil.rmtree(env.watch_dir)

        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            self._tick(sup)

        # Only a heartbeat tick is left. The upload threads exited, so the message does not
        # blame the share for it.
        assert len(sup._cut_off) == 1
        # The runtime's own lines only: a slow observer stop is logged by the monitor, and
        # its warning names the share too.
        said = " ".join(
            r.getMessage() for r in caplog.records if r.name == "data_hub_watcher.runtime"
        )
        assert "heartbeat tick" in said
        assert "upload threads" not in said
        assert "watch folder's share" not in said

    # ------------------------------------------------------------------
    # One failed look is not enough
    # ------------------------------------------------------------------

    def test_a_folder_that_is_unavailable_for_a_moment_costs_the_watcher_nothing(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(runtime, "FOLDER_CONFIRM_DELAY_SECONDS", 0.2)
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        real_problem = models.watch_directory_problem
        answers = [f"watch_directory not found: {env.watch_dir}"]
        looks: list[float] = []

        def blip(path: Path) -> str | None:
            looks.append(time.monotonic())
            return answers.pop(0) if answers else real_problem(path)

        monkeypatch.setattr(models, "watch_directory_problem", blip)

        self._tick(sup)

        # The first look found a problem and the one after the delay didn't: nothing moved,
        # no upload was cut off, and no event or waiting heartbeat says otherwise.
        assert len(looks) == 2
        assert looks[1] - looks[0] >= 0.2
        assert sup.rt is rt and sup.waiting_reason is None
        statuses = [c.args[1]["status"] for c in env.client.send_heartbeat.call_args_list]
        assert statuses == ["watching"]
        events = self._events(env, sup)
        assert self._unavailable_reasons(events) == []
        assert self._started_messages(events) == ["Watcher started on test-host"]

    def test_the_reason_reported_is_the_one_the_second_look_found(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # On Windows, a folder that has been deleted is "delete pending" for a moment: it
        # can still be statted and can't be listed ("Access is denied"), then it is gone.
        sup = env.supervisor()
        sup.start()
        denied = f"watch_directory is not readable: {env.watch_dir} (Access is denied)"
        gone = f"watch_directory not found: {env.watch_dir}"
        answers = [denied, gone]
        real_problem = models.watch_directory_problem
        monkeypatch.setattr(
            models,
            "watch_directory_problem",
            lambda path: answers.pop(0) if answers else real_problem(path),
        )
        shutil.rmtree(env.watch_dir)

        self._tick(sup)

        assert sup.waiting_reason == gone
        self._waiting_tick(sup)
        assert sup.waiting_reason == gone
        # One event, with that reason, and no second one for "not readable".
        assert self._unavailable_reasons(self._events(env, sup)) == [gone]

    # ------------------------------------------------------------------
    # A share that is slow once doesn't end the backoff
    # ------------------------------------------------------------------

    def _waiting_with_a_failing_start(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> WatcherSupervisor:
        """Waiting with its folder there and a start that keeps failing, so a backoff runs."""
        sup = env.supervisor()
        sup.start()
        shutil.rmtree(env.watch_dir)
        self._tick(sup)
        env.watch_dir.mkdir()

        def failing_start(_self: FileMonitor) -> None:
            raise OSError("inotify watch limit reached")

        monkeypatch.setattr(FileMonitor, "start", failing_start)
        self._waiting_tick(sup)
        sup._next_start_attempt = 0.0
        self._waiting_tick(sup)
        assert sup._start_failures == 2
        assert sup._next_start_attempt > time.monotonic()
        assert sup.waiting_reason == "could not start watching: inotify watch limit reached"
        return sup

    @staticmethod
    def _answer_looks(monkeypatch: pytest.MonkeyPatch, *answers: str | None) -> None:
        """Say these for the next looks at the folder, then what is really there."""
        pending = list(answers)
        real_problem = models.watch_directory_problem
        monkeypatch.setattr(
            models,
            "watch_directory_problem",
            lambda path: pending.pop(0) if pending else real_problem(path),
        )

    def test_one_slow_look_does_not_end_the_backoff_of_a_start_that_keeps_failing(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = self._waiting_with_a_failing_start(env, monkeypatch)
        entry = sup.waiting_reason
        next_attempt = sup._next_start_attempt
        sup._blind_rebuilds = 2
        slow = f"watch_directory not responding: {env.watch_dir}"
        self._answer_looks(monkeypatch, slow)

        self._waiting_tick(sup)

        # The look says what is wrong now, and the backoff goes on.
        assert sup.waiting_reason == slow
        assert sup._start_failures == 2 and sup._blind_rebuilds == 2
        assert sup._next_start_attempt == next_attempt

        # The next look finds nothing wrong, but the wait is not over: the reason is the one
        # the wait is for again, not the stale "not responding".
        self._waiting_tick(sup)
        assert sup.waiting_reason == entry
        assert sup._start_failures == 2 and sup._next_start_attempt == next_attempt
        assert sup._waiting is not None
        assert sup._waiting.heartbeat._build_payload("waiting")["status_reason"] == entry

    def test_two_problems_in_a_row_end_the_backoff(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = self._waiting_with_a_failing_start(env, monkeypatch)
        sup._blind_rebuilds = 2
        slow = f"watch_directory not responding: {env.watch_dir}"
        self._answer_looks(monkeypatch, slow, slow)

        self._waiting_tick(sup)
        assert sup._start_failures == 2
        self._waiting_tick(sup)

        # It was away for two checks, so the first start after it is back is not held up.
        assert sup._start_failures == 0 and sup._blind_rebuilds == 0
        assert sup._next_start_attempt == 0.0

    def test_a_look_that_finds_nothing_wrong_between_two_problems_starts_the_count_again(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = self._waiting_with_a_failing_start(env, monkeypatch)
        next_attempt = sup._next_start_attempt
        slow = f"watch_directory not responding: {env.watch_dir}"
        self._answer_looks(monkeypatch, slow, None, slow)

        for _ in range(3):
            self._waiting_tick(sup)

        assert sup._start_failures == 2 and sup._next_start_attempt == next_attempt

    def test_a_folder_that_was_not_found_ends_the_backoff_at_once(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = self._waiting_with_a_failing_start(env, monkeypatch)
        sup._blind_rebuilds = 2
        shutil.rmtree(env.watch_dir)

        self._waiting_tick(sup)

        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        assert sup._start_failures == 0 and sup._blind_rebuilds == 0
        assert sup._next_start_attempt == 0.0

    # ------------------------------------------------------------------
    # Nothing resumed, so no "resumed" event
    # ------------------------------------------------------------------

    def test_a_rebuild_whose_start_fails_queues_no_resumed_event(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)

        def failing_start(_self: FileMonitor) -> None:
            raise OSError("inotify watch limit reached")

        monkeypatch.setattr(FileMonitor, "start", failing_start)

        self._tick(sup)

        reason = "could not start watching: inotify watch limit reached"
        assert sup.waiting_reason == reason
        events = self._events(env, sup)
        # The watcher started once. The failed rebuild is an error, not a second start.
        assert self._started_messages(events) == ["Watcher started on test-host"]
        assert self._unavailable_reasons(events) == [reason]

    def test_a_folder_that_vanishes_during_the_rebuild_queues_no_resumed_event(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        monkeypatch.setattr(FileMonitor, "is_watching", lambda self: False)
        real_teardown = WatcherSupervisor._teardown_for_rebuild

        def teardown_then_lose_the_folder(self_: WatcherSupervisor, **kwargs: Any) -> bool:
            done = real_teardown(self_, **kwargs)
            # Gone during the drain, which can take up to two minutes.
            shutil.rmtree(env.watch_dir)
            return done

        monkeypatch.setattr(
            WatcherSupervisor, "_teardown_for_rebuild", teardown_then_lose_the_folder
        )

        self._tick(sup)

        assert sup.rt is None
        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        events = self._events(env, sup)
        assert self._started_messages(events) == ["Watcher started on test-host"]
        assert self._unavailable_reasons(events) == [sup.waiting_reason]

    # ------------------------------------------------------------------
    # Smaller things
    # ------------------------------------------------------------------

    def test_a_failure_of_the_folder_check_is_logged_as_that(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        sup = env.supervisor()
        sup.start()

        def boom() -> None:
            raise RuntimeError("boom")

        monkeypatch.setattr(sup, "_check_folder", boom)
        sup._request_folder_check()

        with caplog.at_level(logging.ERROR, logger="data_hub_watcher.runtime"):
            sup.poll(timeout=0)

        assert "Checking the watch folder failed" in caplog.text
        assert "config change" not in caplog.text


def _record_handlers(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """Make every `FileMonitor` built from now on keep the event handler it schedules.

    The tests then hand the handler the events watchdog would report.
    """
    from data_hub_watcher import monitor as monitor_module

    handlers: list[Any] = []

    # watchdog types `Observer` as a factory protocol, so ty cannot use it as a base.
    class RecordingObserver(monitor_module.Observer):  # ty: ignore[invalid-base]
        def schedule(self, event_handler: Any, path: Any, **kwargs: Any) -> Any:
            handlers.append(event_handler)
            return super().schedule(event_handler, path, **kwargs)

    monkeypatch.setattr(monitor_module, "Observer", RecordingObserver)
    return handlers


class TestStopSignal:
    """`request_stop` is the one stop signal, and it ends a long start-up scan (watcher 1.4.3).

    The CLI's signal handler and the Windows service's stop both call it. A scan that takes
    minutes on a large folder used to hold a stop until it was done.
    """

    FILE_COUNT = 40

    @pytest.fixture
    def full_scan_cfg(self, env: _Env) -> RunningConfig:
        """A config whose start-up scan queues what is on disk, with many files in the folder."""
        for i in range(self.FILE_COUNT):
            (env.watch_dir / f"RUN{i:03}_a.csv").write_text("a,b\n1,2\n")
        cfg = _cfg(env.watch_dir).model_copy(update={"initial_scan": "full"})
        return env.write_config(cfg)

    @staticmethod
    def _statuses(env: _Env) -> list[str]:
        return [c.args[1]["status"] for c in env.client.send_heartbeat.call_args_list]

    def test_a_stop_requested_during_the_scan_ends_it_and_start_returns(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        scan = count_scan_entries(after=sup.request_stop, n=3)

        sup.start()

        # `start` returned at the third entry of 41, not at the end of the walk.
        assert scan.entries_read == 3
        rt = sup.rt
        assert rt is not None
        assert not rt.monitor._observer.is_alive()
        assert rt.monitor._checker_thread is None
        assert len(rt.monitor._pending) < self.FILE_COUNT

    def test_the_stop_that_follows_is_clean(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        count_scan_entries(after=sup.request_stop, n=3)
        sup.start()

        started = time.monotonic()
        sup.stop(stopped_message="Watcher stopped by user", operator_stop=True)

        assert time.monotonic() - started < 10
        assert self._statuses(env)[-1] == "stopped"
        stopped = [
            e
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
            if e["event_type"] == EventType.WATCHER_STOPPED.value
        ]
        assert [e["message"] for e in stopped] == ["Watcher stopped by user"]
        assert sup.rt is None

    def test_the_files_the_scan_did_not_reach_are_found_by_the_next_start(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        first = env.supervisor(full_scan_cfg)
        count_scan_entries(after=first.request_stop, n=3)
        first.start()
        first.stop(stopped_message="Watcher stopped by user", operator_stop=True)
        state = env.state()
        try:
            # Nothing says any of them was handled.
            assert list(state.iter_uploaded_stat_keys()) == []
            assert list(state.iter_detected_stat_keys()) == []
            assert state.pending_uploads() == []
        finally:
            state.close()

        second = env.supervisor(full_scan_cfg)
        second.start()

        assert second.rt is not None
        # The 40 and the file every `_Env` starts with.
        assert len(second.rt.monitor._pending) == self.FILE_COUNT + 1

    def test_a_baseline_scan_that_was_stopped_is_done_again_at_the_next_start(
        self, env: _Env, count_scan_entries: Callable[..., Any]
    ) -> None:
        for i in range(self.FILE_COUNT):
            (env.watch_dir / f"RUN{i:03}_a.csv").write_text("a,b\n1,2\n")
        # The default config baselines what is on disk at the first start, as `new-only` does,
        # and records the baseline in one go, at the end of the walk.
        cfg = env.write_config(_cfg(env.watch_dir))
        first = env.supervisor(cfg)
        count_scan_entries(after=first.request_stop, n=3)
        first.start()
        first.stop(stopped_message="Watcher stopped by user", operator_stop=True)
        state = env.state()
        try:
            # A partial baseline would count as done: the next start would not baseline the
            # rest, and would upload it as new.
            assert list(state.iter_baseline_stat_keys()) == []
            assert not state.baseline_established()
        finally:
            state.close()

        second = env.supervisor(cfg)
        second.start()

        state = env.state()
        try:
            assert len(list(state.iter_baseline_stat_keys())) == self.FILE_COUNT + 1
            assert state.baseline_established()
        finally:
            state.close()
        assert second.rt is not None and second.rt.monitor._pending == {}

    def test_a_stop_requested_before_the_start_skips_the_scan_and_the_upload_worker(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        scan = count_scan_entries()
        sup.request_stop()

        sup.start()

        rt = sup.rt
        assert rt is not None
        assert scan.entries_read == 0
        assert rt.upload_worker is not None and rt.upload_worker._thread is None
        # The config sync and the first heartbeat are not cut short: the watcher says it is
        # there, and then stops cleanly.
        assert self._statuses(env) == ["watching"]
        sup.stop(stopped_message="Watcher stopped by user", operator_stop=True)
        assert self._statuses(env) == ["watching", "stopped"]

    def test_an_update_restart_ends_the_scan_too(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        # The updater asks for a restart from the heartbeat thread while the scan runs.
        scan = count_scan_entries(after=sup.shutdown_event.set, n=3)

        sup.start()

        assert scan.entries_read == 3
        assert sup.poll(timeout=0) is True

    def test_a_scan_with_no_stop_runs_to_the_end(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        scan = count_scan_entries()

        sup.start()

        assert scan.entries_read == self.FILE_COUNT + 1
        assert sup.rt is not None and sup.rt.monitor._observer.is_alive()

    def test_a_stop_during_a_rebuilds_scan_ends_it_too(
        self, env: _Env, full_scan_cfg: RunningConfig, count_scan_entries: Callable[..., Any]
    ) -> None:
        sup = env.supervisor(full_scan_cfg)
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )
        scan = count_scan_entries(after=sup.request_stop, n=3)

        _deliver(sup, 2)

        assert scan.entries_read == 3
        assert sup.applied_revision == 2

    def test_request_stop_wakes_a_poll_that_is_waiting(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = env.supervisor()
        sup.start()
        returned = threading.Event()
        polling = threading.Thread(
            target=lambda: (sup.poll(timeout=30), returned.set()), daemon=True
        )
        waiting = _signal_on_call(monkeypatch, sup._wake, "wait")
        polling.start()
        assert waiting.wait(10), "the poll never waited"
        assert not returned.is_set()

        sup.request_stop()

        assert returned.wait(10), "the poll stayed in its wait after the stop was requested"
        assert sup.stop_requested.is_set()

    def test_poll_leaves_pending_work_alone_once_a_stop_is_requested(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        env.client.get_latest_config_revision.reset_mock()
        sup._revision_due.set()
        sup._folder_check_due.set()
        sup.request_stop()

        assert sup.poll(timeout=0) is False

        # A rebuild or a folder check now would only hold the stop up.
        env.client.get_latest_config_revision.assert_not_called()
        assert sup.rt is rt


class TestStartAnnouncesTestOnlyOverrides:
    """`start` says which test-only overrides are set, whichever mode it starts in.

    The package index is only read when an upgrade is dispatched, so a PC with
    only that variable left set would otherwise log nothing until it installs
    from the index.
    """

    INDEX_URL = "DATA_HUB_WATCHER_INDEX_URL"
    INDEX = "http://127.0.0.1:8123/simple/"

    def _announcements(self, caplog: pytest.LogCaptureFixture) -> list[str]:
        return [
            r.getMessage()
            for r in caplog.records
            if r.name == "data_hub_watcher.testing_overrides"
            and "Test-only overrides are active" in r.getMessage()
        ]

    def test_an_index_url_set_on_its_own_is_announced_when_watching_starts(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        caplog.set_level(logging.WARNING)
        monkeypatch.setenv(self.INDEX_URL, self.INDEX)
        sup = env.supervisor()

        sup.start()

        assert sup.rt is not None
        (announcement,) = self._announcements(caplog)
        assert f"{self.INDEX_URL}={self.INDEX}" in announcement

    def test_an_index_url_set_on_its_own_is_announced_when_waiting_starts(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        caplog.set_level(logging.WARNING)
        monkeypatch.setenv(self.INDEX_URL, self.INDEX)
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")))

        sup.start()

        assert sup.rt is None and sup.waiting_reason is not None
        (announcement,) = self._announcements(caplog)
        assert f"{self.INDEX_URL}={self.INDEX}" in announcement

    def test_it_is_announced_before_the_first_heartbeat(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        # If starting fails part-way, the log still says what was set.
        caplog.set_level(logging.WARNING)
        monkeypatch.setenv(self.INDEX_URL, self.INDEX)
        seen_when_first_heartbeat_sent: list[int] = []

        def first_heartbeat(*_args: Any, **_kwargs: Any) -> HeartbeatResponse:
            seen_when_first_heartbeat_sent.append(len(self._announcements(caplog)))
            return HeartbeatResponse(ok=True)

        env.client.send_heartbeat.side_effect = first_heartbeat
        sup = env.supervisor()

        sup.start()

        assert seen_when_first_heartbeat_sent[0] == 1

    def test_it_is_announced_once_however_often_the_runtime_is_rebuilt(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        caplog.set_level(logging.WARNING)
        monkeypatch.setenv(self.INDEX_URL, self.INDEX)
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        _deliver(sup, 2)

        assert sup.applied_revision == 2
        assert len(self._announcements(caplog)) == 1

    def test_nothing_is_announced_when_no_override_is_set(
        self, env: _Env, caplog: pytest.LogCaptureFixture
    ) -> None:
        caplog.set_level(logging.WARNING)
        sup = env.supervisor()

        sup.start()

        assert self._announcements(caplog) == []


class _Revisions:
    """Data Hub's config revisions for the test watcher, behind `_Env.client`.

    `…/latest` returns the pending revision if there is one, else the highest, as the
    server does. `from-pc` saves a pending revision based on the newest one, and a
    result marks a revision applied or rejected.
    """

    def __init__(self, client: MagicMock) -> None:
        self.items: list[ConfigRevisionResponse] = []
        self.watcher_status = "watching"
        client.get_latest_config_revision.side_effect = self._latest
        client.list_config_revisions.side_effect = self._list
        client.create_pc_config_revision.side_effect = self._create
        client.report_config_revision_result.side_effect = self._result

    def add(
        self,
        settings: dict[str, Any],
        *,
        status: str = "pending",
        source: str = "web",
        created_at: datetime | None = None,
    ) -> ConfigRevisionResponse:
        revision = _revision(len(self.items) + 1, settings, status=status, source=source)
        if created_at is not None:
            revision.created_at = created_at
        self.items.append(revision)
        return revision

    def _latest(self, watcher_id: str) -> ConfigRevisionResponse | None:
        pending = [r for r in self.items if r.status == "pending"]
        if pending:
            return pending[0]
        return self.items[-1] if self.items else None

    def _list(self, watcher_id: str, *, limit: int | None = None) -> list[ConfigRevisionResponse]:
        return list(reversed(self.items))

    def _create(
        self, watcher_id: str, base: int | None, settings: dict[str, Any]
    ) -> PcConfigRevisionCreated:
        latest = self.items[-1].revision if self.items else None
        if base != latest:
            raise ApiError(
                "Someone changed the settings after this edit started.",
                status_code=409,
                detail=models.ApiErrorDetail(
                    code="CONFLICT",
                    message="stale",
                    details={"reason": "stale_revision", "latest_revision": latest},
                ),
            )
        revision = self.add(settings, source="pc")
        return PcConfigRevisionCreated(
            revision=revision.revision, status="pending", watcher_status=self.watcher_status
        )

    def _result(
        self, watcher_id: str, number: int, status: str, reason: str | None = None
    ) -> ConfigRevisionResponse:
        for i, revision in enumerate(self.items):
            if revision.revision == number:
                self.items[i] = revision.model_copy(
                    update={"status": status, "status_reason": reason}
                )
                return self.items[i]
        raise AssertionError(f"no revision {number}")


@pytest.fixture
def hub(env: _Env) -> _Revisions:
    return _Revisions(env.client)


def _tick(sup: WatcherSupervisor) -> None:
    """One heartbeat tick of the waiting state, then what the main loop does about it."""
    waiting = sup._waiting
    assert waiting is not None and waiting.heartbeat._on_tick is not None
    waiting.heartbeat._on_tick()
    sup.poll(timeout=0)


def _fail_once(monkeypatch: pytest.MonkeyPatch, method: str) -> list[int]:
    """Make the next call of a `StateDB` *method* fail. Returns a list with one item per call."""
    real = getattr(StateDB, method)
    calls: list[int] = []

    def flaky(self: StateDB, *args: Any, **kwargs: Any) -> Any:
        calls.append(1)
        if len(calls) == 1:
            raise sqlite3.OperationalError("database is locked")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(StateDB, method, flaky)
    return calls


def _down(*_a: Any, **_k: Any) -> Any:
    raise ApiError("down", status_code=503)


def _hour(offset: int) -> datetime:
    """*offset* hours from now."""
    return datetime.now(timezone.utc) + timedelta(hours=offset)


needs_symlinks = pytest.mark.skipif(
    sys.platform == "win32", reason="symlinks need privileges on Windows"
)


class TestStartupRow:
    """`startup_row` picks the row of table D from config.yaml and the record."""

    def _record(self, revision: int | None, reason: str | None = None) -> AppliedConfig:
        return AppliedConfig(WATCHER_ID, revision, {"watch_directory": "/data"}, reason)

    def test_settings_in_the_file_and_no_record_are_moved(self) -> None:
        assert startup_row(True, None) is StartupRow.MIGRATE

    def test_settings_in_the_file_and_a_record_are_only_removed_from_it(self) -> None:
        assert startup_row(True, self._record(None)) is StartupRow.STRIP_ONLY
        assert startup_row(True, self._record(3)) is StartupRow.STRIP_ONLY

    def test_settings_in_the_file_after_an_older_watcher_ran_are_moved_again(self) -> None:
        assert startup_row(True, self._record(3), older_watcher_ran=True) is StartupRow.MIGRATE

    def test_a_recorded_revision_runs_as_it_is(self) -> None:
        assert startup_row(False, self._record(3)) is StartupRow.NORMAL

    def test_settings_not_yet_in_data_hub_are_sent_again(self) -> None:
        assert startup_row(False, self._record(None)) is StartupRow.RESEND

    def test_settings_data_hub_refused_run_without_being_sent(self) -> None:
        assert startup_row(False, self._record(None, "too many")) is StartupRow.RUN_UNRECORDED

    def test_no_settings_anywhere_are_fetched(self) -> None:
        assert startup_row(False, None) is StartupRow.FETCH


class TestSettingsAtStart:
    """`WatcherSupervisor.start` carries out each row of table D."""

    def _legacy(self, env: _Env, *, applied: int | None = None) -> RunningConfig:
        """config.yaml as a watcher before 1.5.0 left it, and no record."""
        cfg = _cfg(env.watch_dir)
        env.write_legacy_config(cfg)
        if applied is not None:
            state = env.state()
            state.claim_config_revisions(WATCHER_ID)
            state.set_meta("config_revision_applied", str(applied))
            state.close()
        return cfg

    def _start(self, env: _Env, cfg: RunningConfig | None = None) -> WatcherSupervisor:
        """Start a supervisor on config.yaml as the test left it."""
        connection = (cfg or _cfg(env.watch_dir)).connection()
        sup = WatcherSupervisor(
            client=env.client,
            cfg=connection,
            config_path=env.config_path,
            db_path=env.db_path,
            config_dir=env.tmp_path,
            role="Watcher",
            host="test-host",
        )
        env.supervisors.append(sup)
        sup.start()
        return sup

    @staticmethod
    def _error_kinds(env: _Env, sup: WatcherSupervisor) -> list[str]:
        sup.reporter.flush()
        events = [e for c in env.client.send_events.call_args_list for e in c.args[1]]
        return [
            e["details"]["kind"]
            for e in events
            if e["event_type"] == EventType.ERROR.value and e.get("details")
        ]

    # --- MIGRATE ---------------------------------------------------------------

    def test_migrate_sends_the_settings_as_revision_1_then_empties_the_file(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = self._legacy(env, applied=3)

        sup = self._start(env, cfg)

        # Pushed once, for the history, with what the old watcher had applied.
        assert env.client.push_config.call_args.kwargs["based_on_revision"] == 3
        env.client.create_pc_config_revision.assert_called_once_with(
            WATCHER_ID, None, settings_dict(cfg.instrument)
        )
        # The revision it sent needs no rebuild: it is recorded and reported as applied.
        record = env.record()
        assert record is not None and record.revision == 1
        assert record.settings == settings_dict(cfg.instrument)
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        assert sup.applied_revision == 1
        # config.yaml keeps only how to reach Data Hub.
        saved = yaml.safe_load(env.config_path.read_text(encoding="utf-8"))
        assert saved["instrument"] == {"id": "test-instrument"}
        assert saved["watcher_ids"] == {"staging": WATCHER_ID}
        assert sup.rt is not None
        state = env.state()
        try:
            # The keys of watchers before 1.5.0 are gone.
            assert state.get_meta("config_revision_applied") is None
        finally:
            state.close()

    def test_migrate_records_the_revision_an_old_servers_push_made(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # A server's handling of an old watcher's push saves the first one as an applied
        # `pc` revision. It has the settings, so nothing more is sent.
        cfg = self._legacy(env)
        env.client.push_config.side_effect = lambda *a, **k: (
            hub.add(settings_dict(cfg.instrument), status="applied", source="pc"),
            ConfigChecksumResponse(config_checksum="sha256:x", config_revision=1),
        )[1]

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert sup.applied_revision == 1
        record = env.record()
        assert record is not None and record.revision == 1
        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")

    def test_migrate_applies_a_pending_web_change_and_sends_nothing(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = self._legacy(env, applied=1)
        hub.add(settings_dict(cfg.instrument), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]))

        sup = self._start(env, cfg)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 2
        env.client.create_pc_config_revision.assert_not_called()
        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")

    def test_migrate_with_data_hub_down_keeps_the_settings_and_sends_them_next_time(
        self, env: _Env
    ) -> None:
        cfg = self._legacy(env)
        env.client.get_config_checksum.side_effect = ApiError("down", status_code=503)
        env.client.get_latest_config_revision.side_effect = ApiError("down", status_code=503)
        env.client.list_config_revisions.side_effect = ApiError("down", status_code=503)

        sup = self._start(env, cfg)

        # It runs the settings from the file, which are now in the record, not the file.
        assert sup.rt is not None and sup.applied_revision is None
        record = env.record()
        assert record is not None
        assert (record.revision, record.unrecorded_reason) == (None, None)
        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")
        assert "config_sync_failed" in self._error_kinds(env, sup)
        sup.stop(stopped_message="test")

        # The next start, with Data Hub back, sends them (row RESEND).
        env.client.get_latest_config_revision.side_effect = None
        env.client.list_config_revisions.side_effect = None
        hub = _Revisions(env.client)
        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_called_once()
        assert sup.applied_revision == 1
        assert hub.items[0].status == "applied"

    def test_a_crash_after_the_record_leaves_the_file_to_be_emptied_at_the_next_start(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg = self._legacy(env)

        def crash(*_a: Any, **_k: Any) -> None:
            raise OSError("disk full")

        monkeypatch.setattr(runtime.config_io, "save_config", crash)
        sup = self._start(env, cfg)

        # The record came first, so the settings are safe.
        record = env.record()
        assert record is not None and record.revision == 1
        assert "watch_directory" in env.config_path.read_text(encoding="utf-8")
        sup.stop(stopped_message="test")
        monkeypatch.undo()
        env.client.push_config.reset_mock()
        env.client.create_pc_config_revision.reset_mock()

        # STRIP_ONLY: the next start empties the file and sends nothing.
        sup = self._start(env, cfg)

        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")
        env.client.push_config.assert_not_called()
        env.client.create_pc_config_revision.assert_not_called()
        assert sup.applied_revision == 1

    def test_after_a_rollback_the_settings_in_the_file_are_moved_again(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # This version moved the settings to Data Hub as revision 1.
        cfg = self._legacy(env)
        sup = self._start(env, cfg)
        assert sup.applied_revision == 1
        sup.stop(stopped_message="test")
        # Someone rolled back to an older watcher, put the settings back in config.yaml with
        # a change, and ran it, which wrote its own keys. Then this version again.
        changed = cfg.model_copy(
            update={"instrument": cfg.instrument.model_copy(update={"file_patterns": ["*.txt"]})}
        )
        env.write_legacy_config(changed)
        state = env.state()
        state.set_meta("config_synced_checksum", "sha256:old")
        state.close()
        env.client.create_pc_config_revision.reset_mock()

        sup = self._start(env, changed)

        # The file is newer than the record, so its settings run and go to Data Hub.
        assert _instrument(sup).file_patterns == ["*.txt"]
        env.client.create_pc_config_revision.assert_called_once_with(
            WATCHER_ID, 1, settings_dict(changed.instrument)
        )
        record = env.record()
        assert record is not None and record.revision == 2
        assert record.settings["file_patterns"] == ["*.txt"]
        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")

    def test_settings_in_the_file_that_are_not_valid_stay_there_and_the_watcher_waits(
        self, env: _Env, caplog: pytest.LogCaptureFixture
    ) -> None:
        cfg = self._legacy(env)
        data = yaml.safe_load(env.config_path.read_text(encoding="utf-8"))
        del data["instrument"]["run_detection"]
        env.config_path.write_text(yaml.safe_dump(data), encoding="utf-8")

        with caplog.at_level(logging.INFO, logger="data_hub_watcher.runtime"):
            sup = self._start(env, cfg)

        assert sup.rt is None and sup.waiting_reason == NO_SETTINGS_REASON
        env.client.push_config.assert_not_called()
        env.client.create_pc_config_revision.assert_not_called()
        assert env.record() is None
        # The block stays for the next start, once someone fixes it.
        saved = yaml.safe_load(env.config_path.read_text(encoding="utf-8"))
        assert "watch_directory" in saved["instrument"]
        # One error line that names the file and the problem, with no traceback.
        errors = [r for r in caplog.records if r.levelno >= logging.ERROR]
        assert len(errors) == 1
        assert errors[0].exc_info is None
        message = errors[0].getMessage()
        assert "\n" not in message
        assert str(env.config_path) in message
        assert "run_detection" in message

    @pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
    def test_migrate_matches_a_revision_with_the_folder_as_typed(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # An old watcher's push stored the folder as typed in config.yaml, here a link to
        # the folder the watcher resolves and runs.
        link = env.tmp_path / "data-link"
        link.symlink_to(env.watch_dir, target_is_directory=True)
        cfg = self._legacy(env, applied=1)
        hub.add(_settings(link), status="applied", source="pc")

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert sup.applied_revision == 1
        record = env.record()
        assert record is not None and record.revision == 1

    def test_offline_conflict_won_by_web_applies_it_and_settles_on_the_superseded_number(
        self, env: _Env
    ) -> None:
        # The PC's file changed while offline, and the newer web change (4)
        # won. The server stored the PC's edit after it (5) as superseded,
        # so the push reply and every heartbeat announce 5, while
        # `…/config-revisions/latest` returns the pending revision first.
        cfg = self._legacy(env, applied=3)
        env.client.push_config.return_value = ConfigChecksumResponse(
            config_checksum="sha256:x", config_revision=5
        )
        web = _revision(4, _settings(env.watch_dir, file_patterns=["*.txt"]))
        env.client.get_latest_config_revision.return_value = web

        sup = self._start(env, cfg)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert env.results() == [(WATCHER_ID, 4, "applied", None)]
        assert sup.applied_revision == 4
        env.client.create_pc_config_revision.assert_not_called()

        # Nothing is pending any more, so the server returns the superseded
        # PC edit. It is recorded as seen, never applied or reported.
        env.client.get_latest_config_revision.reset_mock()
        env.client.get_latest_config_revision.return_value = _revision(
            5, _settings(env.watch_dir), status="superseded", source="pc"
        )
        _deliver(sup, 5)

        env.client.get_latest_config_revision.assert_called_once()
        assert sup.seen_revision == 5
        assert sup.applied_revision == 4
        assert env.results() == [(WATCHER_ID, 4, "applied", None)]
        assert (
            sup.rt is not None
            and sup.rt.heartbeat._build_payload("watching")["config_revision"] == 4
        )

        # Later heartbeats that still announce 5 don't fetch it again.
        env.client.get_latest_config_revision.reset_mock()
        _deliver(sup, 5)
        _deliver(sup, 5)
        env.client.get_latest_config_revision.assert_not_called()

    # --- NORMAL ----------------------------------------------------------------

    def test_normal_start_sends_nothing(self, env: _Env, hub: _Revisions) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), revision=1)
        hub.add(settings_dict(cfg.instrument), status="applied")

        sup = self._start(env, cfg)

        env.client.push_config.assert_not_called()
        env.client.get_config_checksum.assert_not_called()
        env.client.create_pc_config_revision.assert_not_called()
        env.client.list_config_revisions.assert_not_called()
        assert sup.applied_revision == 1
        assert sup.rt is not None

    def test_pending_revision_is_applied_before_monitoring(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: list[Any] = []
        real_start = runtime.start_runtime

        def record_start(rt: Any, **kwargs: Any) -> None:
            calls.append(("start", list(rt.monitor._patterns)))
            real_start(rt, **kwargs)

        monkeypatch.setattr(runtime, "start_runtime", record_start)
        cfg = env.write_config(_cfg(env.watch_dir), revision=1)
        hub.add(settings_dict(cfg.instrument), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.csv", "*.txt"]))
        real_result = env.client.report_config_revision_result.side_effect
        env.client.report_config_revision_result.side_effect = lambda *a, **k: (
            calls.append(("result", a[1], a[2])),
            real_result(*a, **k),
        )[1]

        sup = self._start(env, cfg)

        start_index = next(i for i, c in enumerate(calls) if c[0] == "start")
        assert ("result", 2, "applied") in calls[:start_index]
        assert calls[start_index] == ("start", ["*.csv", "*.txt"])
        assert sup.applied_revision == 2
        record = env.record()
        assert record is not None and record.revision == 2

    def test_revisions_of_a_previous_registration_are_forgotten(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # The watcher was deregistered and `init` registered a new one, which
        # kept the state DB. The old watcher had reached revision 12.
        state = env.state()
        state.claim_config_revisions("w-previous")
        state.record_applied_config(
            AppliedConfig("w-previous", 12, _settings(env.watch_dir, file_patterns=["*.old"]))
        )
        state.close()
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]))

        sup = self._start(env)

        # Its record went with it, so the new watcher took its settings from Data Hub.
        assert _instrument(sup).file_patterns == ["*.txt"]
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        state = env.state()
        try:
            assert state.get_meta("config_revision_watcher_id") == WATCHER_ID
        finally:
            state.close()

    # --- RESEND and RUN_UNRECORDED ------------------------------------------------

    def test_resend_sends_the_settings_and_applies_them_without_a_rebuild(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        hub.add(_settings(env.watch_dir, file_patterns=["*.old"]), status="applied")

        sup = self._start(env, cfg)

        # Based on the newest revision, which has other settings.
        env.client.create_pc_config_revision.assert_called_once_with(
            WATCHER_ID, 1, settings_dict(cfg.instrument)
        )
        assert sup.applied_revision == 2
        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        env.client.push_config.assert_not_called()

    def test_resend_records_an_applied_revision_that_has_the_settings(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        hub.add(settings_dict(cfg.instrument), status="applied")

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert sup.applied_revision == 1

    def test_settings_data_hub_refuses_are_run_and_never_sent_again(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        env.client.create_pc_config_revision.side_effect = ApiError(
            "file_patterns: Too many", status_code=400
        )

        sup = self._start(env, cfg)

        assert sup.rt is not None and sup.applied_revision is None
        record = env.record()
        assert record is not None and record.unrecorded_reason == "file_patterns: Too many"
        assert "settings_not_recorded" in self._error_kinds(env, sup)
        sup.stop(stopped_message="test")
        env.client.create_pc_config_revision.reset_mock()

        # RUN_UNRECORDED: the next start runs them and sends nothing.
        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert sup.rt is not None

    def test_a_stale_base_applies_the_newer_change(self, env: _Env, hub: _Revisions) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        web = _settings(env.watch_dir, file_patterns=["*.txt"])
        real_create = env.client.create_pc_config_revision.side_effect

        def someone_was_first(watcher_id: str, base: int | None, settings: Any) -> Any:
            # A change from the web app lands between the read and the send.
            hub.add(web)
            return real_create(watcher_id, base, settings)

        env.client.create_pc_config_revision.side_effect = someone_was_first

        sup = self._start(env, cfg)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 1
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]

    # --- FETCH and no settings (machine E) ------------------------------------------

    def test_fetch_takes_the_newest_applied_revision(self, env: _Env, hub: _Revisions) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir, file_patterns=["*.old"]), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.bad"]), status="rejected")

        sup = self._start(env)

        assert sup.rt is not None
        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 2
        record = env.record()
        assert record is not None and record.revision == 2
        # Taken as it is: nothing reported or sent.
        assert env.results() == []
        env.client.create_pc_config_revision.assert_not_called()

    def test_fetch_applies_the_revision_init_sent(self, env: _Env, hub: _Revisions) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir), source="pc")

        sup = self._start(env)

        assert sup.rt is not None and sup.applied_revision == 1
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]

    def test_with_no_settings_anywhere_it_waits_for_them(self, env: _Env, hub: _Revisions) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)

        sup = self._start(env)

        assert sup.rt is None
        assert sup.cfg is None
        assert sup.waiting_reason == NO_SETTINGS_REASON
        assert sup.waiting_reason == (
            "No settings yet. Run `data-hub-watcher config edit` on this PC."
        )
        assert "no_settings" in self._error_kinds(env, sup)
        waiting = sup._waiting
        assert waiting is not None
        payload = waiting.heartbeat._build_payload("waiting")
        # The heartbeat sends a code, so the web app can tell this wait from a missing
        # folder, whose heartbeat says the problem in words.
        assert payload["status_reason"] == NO_SETTINGS_STATUS_REASON == "no_settings"
        assert "watch_directory" not in payload
        assert "upload_mode" not in payload
        # A tick's look at the folder does nothing: there is no folder.
        sup._check_folder()
        assert sup.waiting_reason == NO_SETTINGS_REASON

        # `config edit` sends the settings, and the next heartbeat brings them.
        hub.add(_settings(env.watch_dir), source="pc")
        _deliver(sup, 1)

        assert sup.rt is not None
        assert sup.waiting_reason is None
        assert sup.applied_revision == 1
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        record = env.record()
        assert record is not None and record.revision == 1

    def test_the_first_settings_for_a_missing_folder_wait_for_it(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # A watcher with no settings has none to keep running, so the first settings are
        # taken even with their folder missing, and it waits for the folder instead.
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        sup = self._start(env)
        later = env.tmp_path / "later"
        hub.add(_settings(later), source="pc")

        _deliver(sup, 1)

        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        assert sup.applied_revision == 1
        assert sup.waiting_reason is not None
        assert "watch_directory not found" in sup.waiting_reason

        later.mkdir()
        sup._check_folder()

        assert sup.rt is not None and sup.waiting_reason is None

    def test_a_pending_first_revision_with_a_missing_folder_is_taken_at_start(
        self, env: _Env, hub: _Revisions
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.tmp_path / "later"), source="pc")

        sup = self._start(env)

        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        assert sup.waiting_reason is not None
        assert "watch_directory not found" in sup.waiting_reason

    # --- a pending revision is never sent over ----------------------------------------

    def test_a_pending_change_the_first_request_missed_is_applied_and_nothing_is_sent(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]))
        # Only the request for the pending revision fails. The list works.
        env.client.get_latest_config_revision.side_effect = _down

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert _instrument(sup).file_patterns == ["*.txt"]
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        assert sup.applied_revision == 1

    def test_a_pending_change_the_pc_rejects_is_settled_before_its_settings_are_sent(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        hub.add(_settings(env.tmp_path / "missing"))
        env.client.get_latest_config_revision.side_effect = [
            ApiError("down", status_code=503),
            _revision(2, settings_dict(cfg.instrument), source="pc"),
        ]

        sup = self._start(env, cfg)

        assert [r.status for r in hub.items] == ["rejected", "applied"]
        env.client.create_pc_config_revision.assert_called_once_with(
            WATCHER_ID, 1, settings_dict(cfg.instrument)
        )
        assert sup.applied_revision == 2

    def test_nothing_is_sent_while_a_revision_stays_pending(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # The old watcher ran revision 1, but its result never arrived, and can't now either.
        cfg = self._legacy(env, applied=1)
        hub.add(_settings(env.watch_dir, file_patterns=["*.old"]))
        env.client.report_config_revision_result.side_effect = _down

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert sup.rt is not None and _instrument(sup).file_patterns == ["*.csv"]
        record = env.record()
        assert record is not None
        assert (record.revision, record.unrecorded_reason) == (None, None)
        assert record.unsent_since is not None

    # --- unsent settings that are out of date --------------------------------------------

    def _unsent(self, env: _Env, since: datetime | None) -> RunningConfig:
        cfg = env.write_config(_cfg(env.watch_dir))
        env.store_record(
            AppliedConfig(WATCHER_ID, None, settings_dict(cfg.instrument), unsent_since=since)
        )
        return cfg

    def test_an_unsent_copy_older_than_the_applied_revision_is_not_sent(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # The other state database's copy was sent as revision 1, and an admin changed it.
        cfg = self._unsent(env, _hour(-5))
        hub.add(settings_dict(cfg.instrument), status="applied", created_at=_hour(-4))
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.txt"]),
            status="applied",
            created_at=_hour(-1),
        )

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_not_called()
        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.rt is not None and sup.applied_revision == 2
        assert env.results() == []
        record = env.record()
        assert record is not None and (record.revision, record.unsent_since) == (2, None)

    def test_unsent_settings_newer_than_the_applied_revision_are_sent(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = self._unsent(env, _hour(-1))
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.txt"]),
            status="applied",
            created_at=_hour(-5),
        )

        sup = self._start(env, cfg)

        env.client.create_pc_config_revision.assert_called_once()
        assert _instrument(sup).file_patterns == ["*.csv"]
        assert sup.applied_revision == 2

    @pytest.mark.parametrize("seen", [0, 2])
    def test_an_out_of_date_copy_kept_because_the_list_failed_is_replaced_at_a_heartbeat(
        self, env: _Env, hub: _Revisions, seen: int
    ) -> None:
        cfg = self._unsent(env, _hour(-5))
        state = env.state()
        state.record_config_revision_seen(seen)
        state.close()
        hub.add(settings_dict(cfg.instrument), status="applied", created_at=_hour(-4))
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.txt"]),
            status="applied",
            created_at=_hour(-1),
        )
        env.client.list_config_revisions.side_effect = _down
        sup = self._start(env, cfg)
        assert _instrument(sup).file_patterns == ["*.csv"]

        _deliver(sup, 2)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 2
        env.client.create_pc_config_revision.assert_not_called()

    def test_a_refusal_keeps_the_settings_after_a_start_that_missed_the_latest_revision(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # The first request fails, so only the list tells the start about revision 1, which is
        # older than the settings that Data Hub then refuses.
        cfg = self._unsent(env, _hour(-1))
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.old"]),
            status="applied",
            created_at=_hour(-5),
        )
        env.client.get_latest_config_revision.side_effect = _down
        env.client.create_pc_config_revision.side_effect = ApiError("Too many", status_code=400)
        sup = self._start(env, cfg)
        env.client.get_latest_config_revision.side_effect = hub._latest

        _deliver(sup, 1)

        assert _instrument(sup).file_patterns == ["*.csv"]
        record = env.record()
        assert record is not None and record.unrecorded_reason == "Too many"

        # A change saved after the refusal still replaces them.
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        _deliver(sup, 2)
        assert _instrument(sup).file_patterns == ["*.txt"]

    def test_unsent_settings_keep_the_time_they_were_first_stored(self, env: _Env) -> None:
        since = _hour(-5)
        cfg = self._unsent(env, since)
        env.client.get_latest_config_revision.side_effect = _down
        env.client.list_config_revisions.side_effect = _down

        self._start(env, cfg)

        record = env.record()
        assert record is not None and record.unsent_since == since

    def test_unsent_settings_with_no_time_get_one_when_they_are_stored_again(
        self, env: _Env
    ) -> None:
        cfg = self._unsent(env, None)
        env.client.get_latest_config_revision.side_effect = _down
        env.client.list_config_revisions.side_effect = _down

        self._start(env, cfg)

        record = env.record()
        assert record is not None and record.unsent_since is not None

    def test_a_move_that_an_error_cut_short_is_done_at_the_next_start(
        self, env: _Env, hub: _Revisions
    ) -> None:
        # A proxy answers the push with its own page. The edit made to the file is only there.
        cfg = self._legacy(env)
        hub.add(_settings(env.watch_dir, file_patterns=["*.old"]), status="applied")
        env.client.push_config.side_effect = ValueError("not JSON")
        sup = self._start(env, cfg)
        assert env.record() is None

        _deliver(sup, 1)

        # The older applied revision doesn't replace it.
        assert _instrument(sup).file_patterns == ["*.csv"]
        assert env.record() is None
        sup.stop(stopped_message="test")
        env.client.push_config.side_effect = None

        sup = self._start(env, cfg)

        assert hub.items[-1].settings == settings_dict(cfg.instrument)
        assert sup.applied_revision == 2

    # --- config.yaml while it is emptied ---------------------------------------------------

    @pytest.mark.parametrize(
        "change",
        [
            {"environment": "production", "watcher_ids": {"production": WATCHER_ID}},
            {"watcher_ids": {"staging": "w-new"}},
        ],
        ids=["environment", "watcher"],
    )
    def test_a_switch_made_during_the_start_is_not_undone(
        self, env: _Env, hub: _Revisions, change: dict[str, Any]
    ) -> None:
        cfg = self._legacy(env)
        written: list[bytes] = []

        def switch_meanwhile(*_a: Any, **_k: Any) -> ConfigChecksumResponse:
            env.write_legacy_config(cfg.model_copy(update=change))
            written.append(env.config_path.read_bytes())
            return ConfigChecksumResponse(config_checksum="sha256:x")

        env.client.push_config.side_effect = switch_meanwhile

        sup = self._start(env, cfg)

        assert sup.rt is not None
        assert [env.config_path.read_bytes()] == written

    def test_another_edit_of_the_file_during_the_start_is_kept(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = self._legacy(env)

        def edit_meanwhile(*_a: Any, **_k: Any) -> ConfigChecksumResponse:
            env.write_legacy_config(cfg.model_copy(update={"initial_scan": "full"}))
            return ConfigChecksumResponse(config_checksum="sha256:x")

        env.client.push_config.side_effect = edit_meanwhile

        self._start(env, cfg)

        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")
        assert load_config(env.config_path).initial_scan == "full"

    def test_a_file_that_can_not_be_read_again_is_left_alone(
        self, env: _Env, hub: _Revisions, caplog: pytest.LogCaptureFixture
    ) -> None:
        cfg = self._legacy(env)

        def break_the_file(*_a: Any, **_k: Any) -> ConfigChecksumResponse:
            env.config_path.write_text("half: [a line", encoding="utf-8")
            return ConfigChecksumResponse(config_checksum="sha256:x")

        env.client.push_config.side_effect = break_the_file

        with caplog.at_level(logging.WARNING, logger="data_hub_watcher.runtime"):
            sup = self._start(env, cfg)

        assert sup.rt is not None
        assert env.config_path.read_text(encoding="utf-8") == "half: [a line"
        assert "the settings stay in it" in caplog.text

    @needs_symlinks
    def test_migrate_sends_the_folder_as_typed_and_needs_no_rebuild(
        self, env: _Env, hub: _Revisions
    ) -> None:
        link = env.tmp_path / "data-link"
        link.symlink_to(env.watch_dir, target_is_directory=True)
        cfg = self._legacy(env)
        data = yaml.safe_load(env.config_path.read_text(encoding="utf-8"))
        data["instrument"]["watch_directory"] = str(link)
        env.config_path.write_text(yaml.safe_dump(data), encoding="utf-8")

        with (
            patch.object(runtime, "config_with_revision") as check,
            patch.object(WatcherSupervisor, "_switch_to") as switch,
        ):
            sup = self._start(env, cfg)

        # The revision made from the settings is neither checked nor switched to.
        check.assert_not_called()
        switch.assert_not_called()
        assert hub.items[0].settings["watch_directory"] == str(link)
        assert env.results() == [(WATCHER_ID, 1, "applied", None)]
        assert env.saved_instrument()["watch_directory"] == str(link)
        assert _instrument(sup).watch_directory == env.watch_dir.resolve()

    # --- settings that could not be loaded (machine E) --------------------------------------

    def _reason_sent(self, sup: WatcherSupervisor) -> Any:
        assert sup._waiting is not None
        return sup._waiting.heartbeat._build_payload("waiting")["status_reason"]

    def test_settings_that_could_not_be_fetched_are_tried_again_at_each_heartbeat(
        self, env: _Env, hub: _Revisions
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir), status="applied")
        # The number was seen before, so no heartbeat announces anything new.
        state = env.state()
        state.claim_config_revisions(WATCHER_ID)
        state.record_config_revision_seen(1)
        state.close()
        env.client.get_latest_config_revision.side_effect = _down
        env.client.list_config_revisions.side_effect = _down

        sup = self._start(env)

        assert sup.rt is None
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON
        assert self._reason_sent(sup) == SETTINGS_UNAVAILABLE_STATUS_REASON
        _tick(sup)
        _tick(sup)
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON
        assert self._error_kinds(env, sup) == ["settings_unavailable"]
        [event] = [
            e
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
            if e["event_type"] == EventType.ERROR.value
        ]
        assert event["details"]["reason"] == SETTINGS_UNAVAILABLE_REASON

        env.client.get_latest_config_revision.side_effect = hub._latest
        env.client.list_config_revisions.side_effect = hub._list
        _tick(sup)

        assert sup.rt is not None and sup.waiting_reason is None
        assert sup.applied_revision == 1

    def test_a_record_that_could_not_be_read_is_read_again(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir), revision=1)
        hub.add(settings_dict(cfg.instrument), status="applied")
        _fail_once(monkeypatch, "applied_config")

        sup = self._start(env, cfg)
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON

        _tick(sup)

        assert sup.rt is not None and sup.waiting_reason is None
        assert sup.applied_revision == 1
        env.client.create_pc_config_revision.assert_not_called()

    def test_a_revision_announced_meanwhile_does_not_replace_unsent_settings(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg = self._unsent(env, _hour(-1))
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.old"]),
            status="applied",
            created_at=_hour(-5),
        )
        _fail_once(monkeypatch, "applied_config")
        sup = self._start(env, cfg)
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON

        _deliver(sup, 1)

        # The start's work is done over, not only the fetch of the revision.
        env.client.create_pc_config_revision.assert_called_once()
        assert sup.rt is not None and _instrument(sup).file_patterns == ["*.csv"]

    def test_the_old_file_is_moved_by_a_later_try(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        cfg = self._legacy(env)
        real = runtime.config_io.has_legacy_settings
        answers = iter([PermissionError("locked")])

        def flaky(path: Path) -> bool:
            for error in answers:
                raise error
            return real(path)

        monkeypatch.setattr(runtime.config_io, "has_legacy_settings", flaky)

        sup = self._start(env, cfg)
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON
        _tick(sup)

        assert sup.rt is not None and sup.applied_revision == 1
        assert hub.items[0].settings == settings_dict(cfg.instrument)
        assert "watch_directory" not in env.config_path.read_text(encoding="utf-8")

    def test_a_try_that_finds_no_settings_anywhere_says_so_and_stops_trying(
        self, env: _Env, hub: _Revisions
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        env.client.list_config_revisions.side_effect = _down
        sup = self._start(env)
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON

        env.client.list_config_revisions.side_effect = hub._list
        _tick(sup)

        assert sup.waiting_reason == NO_SETTINGS_REASON
        assert self._reason_sent(sup) == NO_SETTINGS_STATUS_REASON
        assert self._error_kinds(env, sup) == ["settings_unavailable", "no_settings"]
        env.client.list_config_revisions.reset_mock()
        _tick(sup)
        env.client.list_config_revisions.assert_not_called()

    def test_a_stop_during_a_try_ends_it_after_the_request_in_flight(
        self, env: _Env, hub: _Revisions
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir))
        env.client.get_latest_config_revision.side_effect = _down
        env.client.list_config_revisions.side_effect = _down
        sup = self._start(env)
        waiting = sup._waiting
        env.client.list_config_revisions.reset_mock()

        def stop_meanwhile(watcher_id: str) -> Any:
            sup.request_stop()
            return hub._latest(watcher_id)

        env.client.get_latest_config_revision.side_effect = stop_meanwhile
        _tick(sup)

        # Nothing more is asked, applied or started: `stop` finds the waiting state as it was.
        env.client.list_config_revisions.assert_not_called()
        assert hub.items[0].status == "pending"
        assert sup.rt is None and sup._waiting is waiting

    def test_settings_that_could_not_be_stored_at_start_are_tried_again(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        hub.add(_settings(env.watch_dir), status="applied")
        _fail_once(monkeypatch, "record_applied_config")

        sup = self._start(env)
        assert sup.rt is None and sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON

        _tick(sup)

        assert sup.rt is not None and sup.applied_revision == 1

    def test_settings_that_could_not_be_stored_while_waiting_are_tried_again(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        save_config(_cfg(env.watch_dir).connection(), env.config_path)
        sup = self._start(env)
        assert sup.waiting_reason == NO_SETTINGS_REASON
        # Applied through this PC's other state database.
        hub.add(_settings(env.watch_dir), status="applied")
        _fail_once(monkeypatch, "record_applied_config")

        _deliver(sup, 1)

        assert sup.rt is None and sup.cfg is None
        assert sup.waiting_reason == SETTINGS_UNAVAILABLE_REASON
        assert sup._waiting is not None and not sup._waiting.heartbeat.has_exited()

        _tick(sup)

        assert sup.rt is not None and sup.applied_revision == 1


class TestSameFolderAway:
    """A revision that leaves the folder alone is applied while the folder is away."""

    def test_a_pattern_change_is_applied_while_the_folder_is_missing(
        self, env: _Env, hub: _Revisions
    ) -> None:
        later = env.tmp_path / "later"
        sup = env.supervisor(env.write_config(_cfg(later), revision=1))
        hub.add(_settings(later), status="applied")
        sup.start()
        assert sup.waiting_reason is not None

        hub.add(_settings(later, file_patterns=["*.txt"]))
        _deliver(sup, 2)

        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        assert env.saved_instrument()["file_patterns"] == ["*.txt"]
        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        later.mkdir()
        _tick(sup)
        assert sup.rt is not None and sup.rt.monitor._patterns == ["*.txt"]

    @needs_symlinks
    def test_a_link_that_is_away_is_still_the_same_folder(self, env: _Env, hub: _Revisions) -> None:
        # Like a mapped drive that dropped: the text is the same, but it resolves to itself
        # and not to the folder the watcher runs.
        link = env.tmp_path / "data-link"
        link.symlink_to(env.watch_dir, target_is_directory=True)
        cfg = env.write_config(_cfg(link), revision=1)
        env.store_record(AppliedConfig(WATCHER_ID, 1, _settings(link)))
        hub.add(_settings(link), status="applied")
        sup = env.supervisor(cfg)
        sup.start()
        link.unlink()

        hub.add(_settings(link, file_patterns=["*.txt"]))
        with patch.object(sup, "_forget_old_folder_uploads") as forget:
            _deliver(sup, 2)

        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        forget.assert_not_called()
        assert _instrument(sup).watch_directory == env.watch_dir.resolve()
        assert env.saved_instrument()["watch_directory"] == str(link)

    @needs_symlinks
    def test_the_same_folder_typed_as_a_link_needs_no_rebuild(
        self, env: _Env, hub: _Revisions
    ) -> None:
        link = env.tmp_path / "data-link"
        link.symlink_to(env.watch_dir, target_is_directory=True)
        sup = env.supervisor(env.write_config(_cfg(env.watch_dir), revision=1))
        hub.add(_settings(env.watch_dir), status="applied")
        sup.start()
        old_rt = sup.rt

        hub.add(_settings(link))
        _deliver(sup, 2)

        assert sup.rt is old_rt
        assert env.results() == [(WATCHER_ID, 2, "applied", None)]
        assert env.saved_instrument()["watch_directory"] == str(link)


class TestCatchingUp:
    """A record older than Data Hub's newest applied revision switches to that revision."""

    def _behind(self, env: _Env, hub: _Revisions, *, seen: int | None = None) -> WatcherSupervisor:
        """A supervisor whose record has revision 1, not started yet."""
        cfg = env.write_config(_cfg(env.watch_dir), revision=1)
        hub.add(settings_dict(cfg.instrument), status="applied")
        if seen is not None:
            state = env.state()
            state.record_config_revision_seen(seen)
            state.close()
        return env.supervisor(cfg)

    def test_a_start_switches_to_a_newer_applied_revision_it_has_seen(
        self, env: _Env, hub: _Revisions
    ) -> None:
        sup = self._behind(env, hub, seen=2)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")

        sup.start()

        assert sup.rt is not None and sup.rt.monitor._patterns == ["*.txt"]
        assert sup.applied_revision == 2
        record = env.record()
        assert record is not None and record.revision == 2
        # It was applied before, so there is nothing to report.
        assert env.results() == []
        env.client.create_pc_config_revision.assert_not_called()

    def test_a_heartbeat_switches_a_running_watcher_without_uploading_old_files(
        self, env: _Env, hub: _Revisions
    ) -> None:
        sup = self._behind(env, hub)
        sup.start()
        old_rt = sup.rt
        old_txt = env.watch_dir / "RUN002_old.txt"
        old_txt.write_text("x\n")
        past = old_txt.stat().st_mtime - 600
        os.utime(old_txt, (past, past))
        hub.add(_settings(env.watch_dir, file_patterns=["*.csv", "*.txt"]), status="applied")

        _deliver(sup, 2)

        assert sup.rt is not None and sup.rt is not old_rt
        assert sup.rt.monitor._report_only_paths == {old_txt}
        assert sup.applied_revision == 2
        assert env.results() == []

    def test_a_heartbeat_catches_up_after_a_start_that_could_not_ask(
        self, env: _Env, hub: _Revisions
    ) -> None:
        sup = self._behind(env, hub, seen=2)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        env.client.get_latest_config_revision.side_effect = _down
        sup.start()
        assert _instrument(sup).file_patterns == ["*.csv"]
        env.client.get_latest_config_revision.side_effect = hub._latest

        _deliver(sup, 2)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 2

    @pytest.mark.parametrize("status", ["rejected", "superseded"])
    def test_a_start_finds_the_applied_revision_below_a_resolved_one(
        self, env: _Env, hub: _Revisions, status: str
    ) -> None:
        sup = self._behind(env, hub, seen=3)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.bad"]), status=status)

        sup.start()

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert (sup.applied_revision, sup.seen_revision) == (2, 3)

    def test_a_heartbeat_looks_below_a_rejected_revision_once(
        self, env: _Env, hub: _Revisions
    ) -> None:
        sup = self._behind(env, hub)
        sup.start()
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        hub.add(_settings(env.watch_dir, file_patterns=["*.bad"]), status="rejected")
        # The first list fails, so the number doesn't count as seen.
        env.client.list_config_revisions.side_effect = _down
        _deliver(sup, 3)
        assert (sup.applied_revision, sup.seen_revision) == (1, 1)
        env.client.list_config_revisions.side_effect = hub._list

        _deliver(sup, 3)

        assert _instrument(sup).file_patterns == ["*.txt"]
        assert (sup.applied_revision, sup.seen_revision) == (2, 3)
        env.client.get_latest_config_revision.reset_mock()
        env.client.list_config_revisions.reset_mock()
        _deliver(sup, 3)
        env.client.get_latest_config_revision.assert_not_called()
        env.client.list_config_revisions.assert_not_called()

    def test_a_new_folder_drops_the_old_folders_uploads_and_is_waited_for(
        self, env: _Env, hub: _Revisions
    ) -> None:
        sup = self._behind(env, hub)
        later = env.tmp_path / "later"
        hub.add(_settings(later), status="applied")
        state = env.state()
        state.record_report("RUN001", [], new_run=False, pending_relative_paths=["RUN001_a.csv"])
        state.close()

        sup.start()

        # Not rejected: it was applied once, so the watcher waits for the folder.
        assert env.results() == []
        assert sup.applied_revision == 2
        assert sup.waiting_reason is not None and "not found" in sup.waiting_reason
        state = env.state()
        try:
            assert state.pending_uploads() == []
        finally:
            state.close()

    def test_a_switch_that_fails_keeps_the_old_settings_running(
        self, env: _Env, hub: _Revisions, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup = self._behind(env, hub)
        sup.start()
        real_start = runtime.start_runtime
        attempts: list[list[str]] = []

        def flaky_start(rt: Any, **kwargs: Any) -> None:
            attempts.append(list(rt.monitor._patterns))
            if len(attempts) == 1:
                raise OSError("cannot watch")
            real_start(rt, **kwargs)

        monkeypatch.setattr(runtime, "start_runtime", flaky_start)
        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")

        _deliver(sup, 2)
        _deliver(sup, 2)

        # Back on the old settings, with nothing rejected, and no rebuild at every heartbeat.
        assert attempts == [["*.txt"], ["*.csv"]]
        assert sup.rt is not None and sup.applied_revision == 1
        assert env.results() == []
        record = env.record()
        assert record is not None and record.revision == 1

    def test_refused_settings_stay_until_a_revision_that_was_not_there_before(
        self, env: _Env, hub: _Revisions
    ) -> None:
        cfg = env.write_config(_cfg(env.watch_dir))
        state = env.state()
        state.record_config_revision_seen(1)
        state.close()
        hub.add(_settings(env.watch_dir, file_patterns=["*.old"]), status="applied")
        sup = env.supervisor(cfg)

        sup.start()
        assert _instrument(sup).file_patterns == ["*.csv"]

        hub.add(_settings(env.watch_dir, file_patterns=["*.txt"]), status="applied")
        _deliver(sup, 2)
        assert _instrument(sup).file_patterns == ["*.txt"]
        assert sup.applied_revision == 2

    @pytest.mark.parametrize(("saved", "patterns"), [(-5, ["*.csv"]), (5, ["*.txt"])])
    def test_unsent_settings_only_give_way_to_a_revision_saved_after_them(
        self, env: _Env, hub: _Revisions, saved: int, patterns: list[str]
    ) -> None:
        # Data Hub can't be reached at the start, so the settings are still unsent when a
        # heartbeat gets through.
        cfg = env.write_config(_cfg(env.watch_dir), unrecorded_reason=None)
        env.client.get_latest_config_revision.side_effect = _down
        env.client.list_config_revisions.side_effect = _down
        sup = env.supervisor(cfg)
        sup.start()
        env.client.get_latest_config_revision.side_effect = hub._latest
        env.client.list_config_revisions.side_effect = hub._list
        hub.add(
            _settings(env.watch_dir, file_patterns=["*.txt"]),
            status="applied",
            created_at=_hour(saved),
        )

        _deliver(sup, 1)

        assert _instrument(sup).file_patterns == patterns


class TestOldServer:
    def _client_returning(self, status: int, body: Any) -> DataHubClient:
        client = DataHubClient("https://example.test/api/v1", api_key="dhub_test")
        resp = MagicMock()
        resp.ok = 200 <= status < 300
        resp.status_code = status
        resp.json.return_value = body
        resp.text = "Not Found"
        client._session.request = MagicMock(return_value=resp)
        return client

    def test_404_on_new_endpoints_returns_nothing_and_logs_once(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        client = self._client_returning(404, {"error": {"code": "NOT_FOUND", "message": "nope"}})

        with caplog.at_level(logging.DEBUG, logger="data_hub_watcher.api_client"):
            assert client.get_latest_config_revision("w-1") is None
            assert client.get_latest_config_revision("w-1") is None

        records = [r for r in caplog.records if r.name == "data_hub_watcher.api_client"]
        assert len(records) == 1
        assert records[0].levelno == logging.INFO

    def test_old_heartbeat_reply_never_triggers_a_fetch(self) -> None:
        reply = HeartbeatResponse.model_validate({"ok": True})
        assert reply.config_revision is None
        pushed = ConfigChecksumResponse.model_validate({"config_checksum": "sha256:x"})
        assert pushed.config_revision is None

    def test_supervisor_runs_quietly_against_an_old_server(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        _deliver(sup, None)

        assert sup.rt is not None
        assert sup.applied_revision is None and sup.seen_revision is None
        env.client.report_config_revision_result.assert_not_called()
        kinds = [
            e.get("details", {}).get("kind")
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
        ]
        assert "config_sync_failed" not in kinds


class TestStopMarksASystemShutdown:
    """`WatcherSupervisor.stop` sends the final heartbeat, running or waiting, and marks it
    when Windows is shutting down (the server then keeps requested uploads queued)."""

    @staticmethod
    def _final_heartbeat(env: _Env) -> dict[str, Any]:
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "stopped"
        return payload

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_system_shutdown_marks_the_final_heartbeat(self, env: _Env, waiting: bool) -> None:
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting

        sup.stop(stopped_message="Service stopped: Windows is shutting down", system_shutdown=True)

        assert self._final_heartbeat(env)["status_reason"] == "system_shutdown"

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_any_other_stop_does_not(self, env: _Env, waiting: bool) -> None:
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting

        sup.stop(stopped_message="Service stopped")

        assert "status_reason" not in self._final_heartbeat(env)

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_system_shutdown_sends_the_last_requests_with_a_short_timeout(
        self, env: _Env, waiting: bool
    ) -> None:
        # Windows ends the service within about 10 s, so the final heartbeat and the events
        # can't wait for the client's usual 5 s connect and 30 s read.
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting

        sup.stop(stopped_message="Service stopped: Windows is shutting down", system_shutdown=True)

        for send in (env.client.send_heartbeat, env.client.send_events):
            connect, read = send.call_args.kwargs["timeout"]
            assert 0 < connect <= 2
            assert 0 < read <= 3
        assert self._final_heartbeat(env)["status"] == "stopped"
        stopped = [
            e
            for c in env.client.send_events.call_args_list
            for e in c.args[1]
            if e["event_type"] == "watcher_stopped"
        ]
        assert [e["message"] for e in stopped] == ["Service stopped: Windows is shutting down"]

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_any_other_stop_sends_the_last_requests_with_what_the_stop_can_spare(
        self, env: _Env, waiting: bool
    ) -> None:
        # Every stop is limited to 25 s, so the last two requests get the client's usual
        # timeout cut down to fit, which is longer than at a shutdown.
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting

        sup.stop(stopped_message="Service stopped")

        for send in (env.client.send_heartbeat, env.client.send_events):
            connect, read = send.call_args.kwargs["timeout"]
            assert SYSTEM_SHUTDOWN_HTTP_TIMEOUT[0] < connect <= DEFAULT_TIMEOUT[0]
            # Long enough for a server that takes 6 s to answer.
            assert max(SYSTEM_SHUTDOWN_HTTP_TIMEOUT[1], 6) < read <= DEFAULT_TIMEOUT[1]
            assert connect + read <= STOP_BUDGET_SECONDS

    @pytest.mark.parametrize("system_shutdown", [False, True], ids=["stop", "shutdown"])
    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_the_stop_event_reaches_the_server_before_the_final_heartbeat(
        self, env: _Env, waiting: bool, system_shutdown: bool
    ) -> None:
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting
        sent: list[str] = []
        env.client.send_heartbeat.side_effect = lambda _id, payload, **_kw: sent.append(
            f"heartbeat {payload['status']}"
        )
        env.client.send_events.side_effect = lambda _id, events, **_kw: sent.extend(
            f"event {e['event_type']}" for e in events
        )

        sup.stop(stopped_message="Service stopped", system_shutdown=system_shutdown)

        assert sent.index("event watcher_stopped") < sent.index("heartbeat stopped")
        assert sent[-1] == "heartbeat stopped"


class TestStopMarksAnUpdate:
    """`WatcherSupervisor.stop` marks the final heartbeat `auto_update` for an update.

    The server then keeps the instrument's requested uploads queued for the watcher to
    upload after it starts again. An update is under way when an in-process update was
    installed (the `watch` CLI, or a pip-installed service) or when the updater handed an
    upgrade to the Windows worker, which stops the service from outside.
    """

    @staticmethod
    def _started(env: _Env, *, waiting: bool) -> WatcherSupervisor:
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")) if waiting else None)
        sup.start()
        assert (sup.waiting_reason is not None) is waiting
        return sup

    @staticmethod
    def _hand_off_to_the_worker(sup: WatcherSupervisor) -> None:
        # What the updater records once `schtasks` has accepted the upgrade.
        sup._handoff.record("9.9.9")

    @staticmethod
    def _final_status_reason(env: _Env) -> str | None:
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "stopped"
        return payload.get("status_reason")

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_an_in_process_update_marks_the_final_heartbeat(self, env: _Env, waiting: bool) -> None:
        sup = self._started(env, waiting=waiting)
        # What the updater does once the new version is installed.
        sup.upgrade_restart_event.set()

        sup.stop(stopped_message="Watcher restarting for auto-update")

        assert self._final_status_reason(env) == "auto_update"

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_hand_off_to_the_worker_marks_the_final_heartbeat(
        self, env: _Env, waiting: bool
    ) -> None:
        sup = self._started(env, waiting=waiting)
        self._hand_off_to_the_worker(sup)

        # The worker's `Stop-Service` is an ordinary stop for the service loop.
        sup.stop(stopped_message="Service stopped")

        assert self._final_status_reason(env) == "auto_update"

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_system_shutdown_wins_over_an_update(self, env: _Env, waiting: bool) -> None:
        sup = self._started(env, waiting=waiting)
        sup.upgrade_restart_event.set()
        self._hand_off_to_the_worker(sup)

        sup.stop(stopped_message="Service stopped: Windows is shutting down", system_shutdown=True)

        assert self._final_status_reason(env) == "system_shutdown"

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_stop_the_operator_asked_for_is_never_marked(self, env: _Env, waiting: bool) -> None:
        # Ctrl+C in the CLI, even with an update installed or handed off at that moment.
        sup = self._started(env, waiting=waiting)
        sup.upgrade_restart_event.set()
        self._hand_off_to_the_worker(sup)

        sup.stop(stopped_message="Watcher stopped by user", operator_stop=True)

        assert self._final_status_reason(env) is None

    @pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
    def test_a_stop_with_no_update_under_way_is_not_marked(self, env: _Env, waiting: bool) -> None:
        sup = self._started(env, waiting=waiting)

        sup.stop(stopped_message="Service stopped")

        assert self._final_status_reason(env) is None


class TestHandOffToTheWorker:
    """What the supervisor keeps of an upgrade handed to the Windows worker.

    The updater records the hand-off in the supervisor's `UpgradeHandoff`, so it
    outlives the runtime: a runtime is built again, with a new updater, for a config
    revision, when the watch folder comes back, and when a start fails. Each test
    dispatches through the updater's real tick, with `schtasks` and the install
    method stood in for, so the worker's own work is not run.
    """

    @staticmethod
    def _windows_uv_tool(env: _Env, monkeypatch: pytest.MonkeyPatch) -> list[None]:
        """Make every updater dispatch a mandatory update to the worker.

        Returns the list that gets an item for every `schtasks /Run`.
        """
        from data_hub_watcher import updater as updater_module
        from data_hub_watcher.models import WatcherUpdateInfoResponse
        from data_hub_watcher.self_update import InstallMethod

        monkeypatch.setattr(updater_module.sys, "platform", "win32")
        monkeypatch.setattr(updater_module, "detect_install_method", lambda: InstallMethod.UV_TOOL)
        monkeypatch.setattr(
            updater_module,
            "_resolve_uv_executable",
            lambda **_kw: ("/fake/uv.exe", ["/fake/uv.exe"]),
        )
        monkeypatch.setattr(updater_module, "detect_installed_extras", lambda: [])
        triggers: list[None] = []
        monkeypatch.setattr(
            "data_hub_watcher.scheduled_task.trigger_upgrade_task",
            lambda **_kw: triggers.append(None),
        )
        env.client.get_update_info.return_value = WatcherUpdateInfoResponse(
            latest_version="9.9.9", mandatory=True
        )
        return triggers

    @staticmethod
    def _tick(sup: WatcherSupervisor) -> None:
        """One heartbeat tick of whatever runs: the updater's `on_tick` runs from it."""
        if sup.rt is not None:
            heartbeat = sup.rt.heartbeat
        else:
            assert sup._waiting is not None
            heartbeat = sup._waiting.heartbeat
        assert heartbeat._on_tick is not None
        heartbeat._on_tick()

    @staticmethod
    def _updater(sup: WatcherSupervisor) -> Any:
        if sup.rt is not None:
            return sup.rt.updater
        assert sup._waiting is not None
        return sup._waiting.updater

    @staticmethod
    def _final_status_reason(env: _Env) -> str | None:
        payload = env.client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "stopped"
        return payload.get("status_reason")

    @staticmethod
    def _flushed_event_types(env: _Env) -> list[str]:
        return [e["event_type"] for c in env.client.send_events.call_args_list for e in c.args[1]]

    def _hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch, *, waiting: bool = False
    ) -> tuple[WatcherSupervisor, list[None], list[float]]:
        """A started supervisor whose first tick handed an upgrade to the worker."""
        triggers = self._windows_uv_tool(env, monkeypatch)
        now = [1_000.0]
        sup = env.supervisor(
            env.write_config(_cfg(env.tmp_path / "later")) if waiting else None,
            upgrade_handoff=UpgradeHandoff(clock=lambda: now[0]),
        )
        sup.start()
        assert (sup.waiting_reason is not None) is waiting
        self._tick(sup)
        assert triggers == [None]
        return sup, triggers, now

    def _assert_kept(self, env: _Env, sup: WatcherSupervisor, triggers: list[None]) -> None:
        """The runtime was built again, and the hand-off is neither lost nor repeated."""
        env.client.get_update_info.reset_mock()
        updater = self._updater(sup)

        result = updater.on_tick()

        assert result is not None and result.reason == "upgrade handed to the worker"
        env.client.get_update_info.assert_not_called()
        assert triggers == [None]
        # The worker's `Stop-Service` is an ordinary stop for the service loop.
        sup.stop(stopped_message="Service stopped")
        assert self._final_status_reason(env) == "auto_update"

    def test_a_config_revision_rebuild_keeps_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The heartbeat before the dispatching tick carried a new revision, and the tick
        # that dispatched ran before the poll thread rebuilt the runtime.
        sup, triggers, _now = self._hand_off(env, monkeypatch)
        old_updater = self._updater(sup)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        assert sup.rt is not None and self._updater(sup) is not old_updater
        self._assert_kept(env, sup, triggers)

    def test_the_switch_from_waiting_to_watching_keeps_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup, triggers, _now = self._hand_off(env, monkeypatch, waiting=True)
        old_updater = self._updater(sup)
        (env.tmp_path / "later").mkdir()
        # The next tick still has the hand-off, and the folder check it starts rebuilds.
        self._tick(sup)
        sup.poll(timeout=0)

        assert sup.rt is not None and sup.waiting_reason is None
        assert self._updater(sup) is not old_updater
        self._assert_kept(env, sup, triggers)

    def test_a_rollback_after_a_failed_start_keeps_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup, triggers, _now = self._hand_off(env, monkeypatch)
        old_updater = self._updater(sup)
        real_start = runtime.start_runtime
        attempts: list[None] = []

        def flaky_start(rt: Any, **kwargs: Any) -> None:
            attempts.append(None)
            if len(attempts) == 1:
                raise OSError("cannot watch")
            real_start(rt, **kwargs)

        monkeypatch.setattr(runtime, "start_runtime", flaky_start)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        # The new config failed, and the previous one runs again with a new updater.
        assert len(attempts) == 2 and sup.rt is not None
        assert self._updater(sup) is not old_updater
        self._assert_kept(env, sup, triggers)

    def test_the_fallback_to_waiting_after_a_failed_start_keeps_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup, triggers, _now = self._hand_off(env, monkeypatch)
        old_updater = self._updater(sup)

        def failing_start(rt: Any, **kwargs: Any) -> None:
            raise OSError("cannot watch")

        monkeypatch.setattr(runtime, "start_runtime", failing_start)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.txt"])
        )

        _deliver(sup, 2)

        # Neither config could start, so only the heartbeat and a new updater run.
        assert sup.rt is None and sup.waiting_reason is not None
        assert self._updater(sup) is not old_updater
        self._assert_kept(env, sup, triggers)

    def test_a_stop_after_the_window_by_the_clock_is_the_workers_until_a_tick_ends_it(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A late worker stops the service just before the window ends, and the service
        # loop notices the stop up to a second later, when the clock says it is over.
        sup, _triggers, now = self._hand_off(env, monkeypatch)
        now[0] += UPGRADE_HANDOFF_TIMEOUT_SECONDS + 0.3

        sup.stop(stopped_message="Service stopped")

        assert self._final_status_reason(env) == "auto_update"

    def test_a_tick_that_runs_during_the_stop_does_not_end_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from data_hub_watcher.updater import upgrade_marker_path
        from data_hub_watcher.upgrade_worker import upgrade_request_path

        sup, triggers, now = self._hand_off(env, monkeypatch)
        updater = self._updater(sup)
        now[0] += UPGRADE_HANDOFF_TIMEOUT_SECONDS + 1
        env.client.get_update_info.reset_mock()
        ticks: list[Any] = []

        def final_heartbeat_with_a_tick(
            _watcher_id: str, payload: dict[str, Any], **_kw: Any
        ) -> Any:
            # A heartbeat tick that is still running when the stop begins reaches the
            # updater after the stop has chosen its reason.
            if payload["status"] == "stopped":
                ticks.append(updater.on_tick())
            return HeartbeatResponse(ok=True)

        env.client.send_heartbeat.side_effect = final_heartbeat_with_a_tick

        sup.stop(stopped_message="Service stopped")

        assert ticks == [None]
        assert self._final_status_reason(env) == "auto_update"
        assert EventType.UPDATE_FAILED.value not in self._flushed_event_types(env)
        # What the worker reads, and the next process's marker, are still there.
        assert upgrade_request_path(env.tmp_path).exists()
        assert upgrade_marker_path(env.tmp_path).exists()
        env.client.get_update_info.assert_not_called()
        assert triggers == [None]

    def test_a_tick_that_runs_while_the_uploads_finish_does_not_end_the_hand_off(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from data_hub_watcher.updater import upgrade_marker_path
        from data_hub_watcher.upgrade_worker import upgrade_request_path

        sup, triggers, now = self._hand_off(env, monkeypatch)
        assert sup.rt is not None
        updater = self._updater(sup)
        heartbeat = sup.rt.heartbeat
        now[0] += UPGRADE_HANDOFF_TIMEOUT_SECONDS + 1
        env.client.get_update_info.reset_mock()
        on_tick_results: list[Any] = []
        real_on_tick = updater.on_tick
        real_request_stop = sup.rt.uploader.request_stop

        def recording_on_tick() -> Any:
            on_tick_results.append(real_on_tick())
            return on_tick_results[-1]

        def request_stop_then_tick() -> None:
            # The heartbeat loop goes on ticking until the uploads have stopped, which can
            # take most of the stop's budget. A tick in that time reaches the updater after
            # the stop has chosen its reason, and while the window by the clock is over.
            real_request_stop()
            heartbeat._tick()

        monkeypatch.setattr(updater, "on_tick", recording_on_tick)
        monkeypatch.setattr(sup.rt.uploader, "request_stop", request_stop_then_tick)

        sup.stop(stopped_message="Service stopped")

        assert on_tick_results == [None]
        assert self._final_status_reason(env) == "auto_update"
        assert EventType.UPDATE_FAILED.value not in self._flushed_event_types(env)
        assert upgrade_request_path(env.tmp_path).exists()
        assert upgrade_marker_path(env.tmp_path).exists()
        env.client.get_update_info.assert_not_called()
        assert triggers == [None]

    def test_a_stop_after_the_tick_that_ended_the_hand_off_is_not_marked(
        self, env: _Env, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        sup, _triggers, now = self._hand_off(env, monkeypatch)
        now[0] += UPGRADE_HANDOFF_TIMEOUT_SECONDS
        self._tick(sup)

        sup.stop(stopped_message="Service stopped")

        assert self._final_status_reason(env) is None


class TestHeartbeatRevisionFields:
    def _loop(self, client: MagicMock, **kwargs: Any) -> HeartbeatLoop:
        return HeartbeatLoop(
            client=client,
            watcher_id=WATCHER_ID,
            interval_seconds=60,
            event_reporter=MagicMock(),
            instrument_id="inst-1",
            watch_directory="/tmp/watch",
            upload_mode="auto",
            **kwargs,
        )

    def test_payload_carries_applied_revision_and_reply_is_forwarded(self) -> None:
        client = MagicMock()
        client.send_heartbeat.return_value = HeartbeatResponse(ok=True, config_revision=7)
        seen: list[int | None] = []
        loop = self._loop(client, config_revision=lambda: 6, on_config_revision=seen.append)

        loop._send_heartbeat("watching")

        payload = client.send_heartbeat.call_args.args[1]
        assert payload["config_revision"] == 6
        assert "status_reason" not in payload
        assert seen == [7]

    def test_waiting_status_sends_reason(self) -> None:
        client = MagicMock()
        client.send_heartbeat.return_value = HeartbeatResponse(ok=True)
        loop = self._loop(client, status="waiting", status_reason="watch_directory not found: X")

        loop._tick()

        payload = client.send_heartbeat.call_args.args[1]
        assert payload["status"] == "waiting"
        assert payload["status_reason"] == "watch_directory not found: X"

    def test_failed_heartbeat_does_not_forward_a_revision(self) -> None:
        client = MagicMock()
        client.send_heartbeat.side_effect = ApiError("offline", status_code=0)
        seen: list[int | None] = []
        loop = self._loop(client, on_config_revision=seen.append)

        loop._send_heartbeat("watching")

        assert seen == []


def _heartbeat_counts(env: _Env) -> list[tuple[str, int, int, int]]:
    """`(status, files uploaded, runs reported, errors)` of every heartbeat sent so far."""
    return [
        (
            call.args[1]["status"],
            call.args[1]["files_uploaded_since_last_heartbeat"],
            call.args[1]["runs_reported_since_last_heartbeat"],
            call.args[1]["errors_since_last_heartbeat"],
        )
        for call in env.client.send_heartbeat.call_args_list
    ]


class TestCountsAcrossRebuilds:
    """The supervisor owns the heartbeat counts, as it owns the event reporter.

    A rebuild stops the old heartbeat loop without a final heartbeat, and the waiting state
    runs a loop of its own. Counts the old loop hadn't sent yet are sent by the next one.
    """

    def test_every_part_of_the_runtime_counts_into_the_supervisors_counters(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        rt = sup.rt
        assert rt is not None

        assert rt.counters is sup.counters
        assert rt.heartbeat.counters is sup.counters
        assert rt.uploader._counters is sup.counters
        assert rt.detector._counters is sup.counters
        assert rt.updater._counters is sup.counters

    def test_counts_not_yet_sent_survive_a_rebuild(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        old_rt = sup.rt
        assert old_rt is not None
        # Counted since the start-up heartbeat, so the old loop never sent them.
        sup.counters.add_files_uploaded(2)
        sup.counters.add_runs_reported()
        sup.counters.add_errors(3)
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        sup._on_heartbeat_revision(2)
        assert sup.poll(timeout=0) is False

        new_rt = sup.rt
        assert new_rt is not None and new_rt is not old_rt
        assert new_rt.counters is sup.counters
        # The new loop's start-up heartbeat is the first one after the rebuild.
        assert _heartbeat_counts(env)[-1] == ("watching", 2, 1, 3)

    def test_counts_not_yet_sent_survive_the_switch_from_waiting_to_watching(
        self, env: _Env
    ) -> None:
        sup = env.supervisor(env.write_config(_cfg(env.tmp_path / "later")))
        sup.start()
        waiting = sup._waiting
        assert waiting is not None
        assert waiting.heartbeat.counters is sup.counters
        assert waiting.updater._counters is sup.counters
        sup.counters.add_errors(2)

        (env.tmp_path / "later").mkdir()
        assert waiting.heartbeat._on_tick is not None
        waiting.heartbeat._on_tick()
        sup.poll(timeout=0)

        assert sup.rt is not None
        assert sup.rt.counters is sup.counters
        assert _heartbeat_counts(env)[-1] == ("watching", 0, 0, 2)

    def test_counts_not_yet_sent_survive_the_fall_back_to_waiting(self, env: _Env) -> None:
        sup = env.supervisor()
        sup.start()
        assert sup.rt is not None
        sup.counters.add_files_uploaded(4)

        sup._teardown_for_rebuild()
        sup._enter_waiting("could not start watching: test", started_message="Watcher restarted")

        assert sup._waiting is not None
        assert sup._waiting.heartbeat.counters is sup.counters
        assert _heartbeat_counts(env)[-1] == ("waiting", 4, 0, 0)

    def test_the_counts_of_a_heartbeat_that_failed_reach_the_server_after_a_rebuild(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        sup.counters.add_files_uploaded(2)
        env.client.send_heartbeat.side_effect = ApiError("down", status_code=503)
        assert sup.rt is not None
        sup.rt.heartbeat._send_heartbeat()  # Refused: the 2 are given back.
        env.client.send_heartbeat.side_effect = None
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        sup._on_heartbeat_revision(2)
        sup.poll(timeout=0)

        assert _heartbeat_counts(env)[-1] == ("watching", 2, 0, 0)


class TestSavedEventsAcrossRestarts:
    """The supervisor's reporter saves its events in the state database it opens in `start`.

    `start` attaches the database and `stop` detaches it before the close, so events that
    couldn't be sent when the watcher stopped (or when it was killed) go out after the next
    start, and an event queued after the close doesn't open the database again.
    """

    @staticmethod
    def _sent_messages(env: _Env) -> list[str]:
        return [e["message"] for c in env.client.send_events.call_args_list for e in c.args[1]]

    def test_events_that_could_not_be_sent_at_a_stop_are_sent_after_the_next_start(
        self, env: _Env
    ) -> None:
        first = env.supervisor()
        first.start()
        env.client.send_events.reset_mock()
        # The server can't be reached when the watcher stops, so `watcher_stopped` isn't sent.
        env.client.send_events.side_effect = ApiError("offline", status_code=0)
        first.reporter.report_error("upload_queue_poll_failed", "queued before the stop")

        first.stop(stopped_message="Watcher stopped")

        state = env.state()
        try:
            saved = [json.loads(raw)["message"] for _id, raw in state.pending_events(WATCHER_ID)]
        finally:
            state.close()
        assert saved == ["queued before the stop", "Watcher stopped"]

        env.client.send_events.reset_mock(side_effect=True)
        second = env.supervisor()
        second.start()

        sent = self._sent_messages(env)
        # What the first process saved goes out first, in order, then what the second queued.
        assert sent[:2] == ["queued before the stop", "Watcher stopped"]
        assert any(m.startswith("Watcher started on test-host") for m in sent[2:])
        state = env.state()
        try:
            assert state.pending_events(WATCHER_ID) == []
        finally:
            state.close()

    def test_start_sends_what_an_earlier_process_saved_and_discards_another_watchers(
        self, env: _Env
    ) -> None:
        def event(message: str) -> str:
            return json.dumps(
                {
                    "event_type": "error",
                    "timestamp": "2026-01-01T00:00:00+00:00",
                    "message": message,
                    "details": {"kind": "from_an_earlier_process"},
                }
            )

        state = env.state()
        try:
            state.add_pending_event("w-an-earlier-registration", event("not this watcher's"))
            state.add_pending_event(WATCHER_ID, event("saved before the kill"))
        finally:
            state.close()

        sup = env.supervisor()
        sup.start()

        sent = self._sent_messages(env)
        assert "not this watcher's" not in sent
        assert sent.index("saved before the kill") == 0
        state = env.state()
        try:
            assert state.pending_events("w-an-earlier-registration") == []
            assert state.pending_events(WATCHER_ID) == []
        finally:
            state.close()

    def test_the_events_of_a_runtime_that_is_rebuilt_are_saved_and_sent_once(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        env.client.get_latest_config_revision.return_value = _revision(
            2, _settings(env.watch_dir, file_patterns=["*.csv", "*.txt"])
        )

        sup._on_heartbeat_revision(2)
        sup.poll(timeout=0)
        # What the rebuild queued after its start-up flush (the config push) goes out with
        # the next tick's flush.
        sup.reporter.flush()

        sent = self._sent_messages(env)
        assert len([m for m in sent if m.startswith("Watcher restarted")]) == 1
        state = env.state()
        try:
            assert state.pending_events(WATCHER_ID) == []
        finally:
            state.close()

    def test_the_stop_gives_a_flush_a_tick_left_running_a_moment_before_it_detaches_the_store(
        self, env: _Env
    ) -> None:
        # A tick's flush that is still sending can only delete the events it sends while the
        # store is attached, so the stop waits for it, but never past its own limit.
        sup = env.supervisor()
        sup.start()

        with patch.object(sup.reporter, "detach_store", wraps=sup.reporter.detach_store) as detach:
            sup.stop(stopped_message="Watcher stopped")

        assert 0 < detach.call_args.kwargs["wait_for_flush"] <= STOP_FLUSH_WAIT_SECONDS

    def test_a_stop_that_has_used_up_its_time_does_not_wait_for_a_flush_to_detach_the_store(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()

        with (
            patch.object(runtime, "_stop_deadline", return_value=time.monotonic() - 1),
            patch.object(sup.reporter, "detach_store", wraps=sup.reporter.detach_store) as detach,
        ):
            sup.stop(stopped_message="Watcher stopped")

        assert detach.call_args.kwargs["wait_for_flush"] == 0

    def test_an_event_queued_after_the_stop_does_not_open_the_closed_database_again(
        self, env: _Env
    ) -> None:
        sup = env.supervisor()
        sup.start()
        sup.stop(stopped_message="Watcher stopped")
        assert sup._state is not None
        assert not sup._state._connections

        # As from a heartbeat tick that the stop left running.
        sup.reporter.report_error("heartbeat_recovered", "late")

        assert sup.reporter._store is None
        assert not sup._state._connections
        state = env.state()
        try:
            assert state.pending_events(WATCHER_ID) == []
        finally:
            state.close()

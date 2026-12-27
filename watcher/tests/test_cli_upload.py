"""Tests for how the one-shot `data-hub-watcher upload` command builds its uploader.

The command must give the uploader the instrument's `upload_parallelism` and a
stop event that Ctrl-C sets, so upload threads that are still running start no
more parts or files before the process exits.
"""

from __future__ import annotations
import threading
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import yaml
from click.testing import CliRunner, Result

from data_hub_watcher import cli as cli_module
from data_hub_watcher.config_io import save_config
from data_hub_watcher.models import (
    ConfigRevisionResponse,
    InstrumentConfig,
    RunDetectionConfig,
    RunningConfig,
    UploadQueueFile,
    UploadQueueResponse,
)
from data_hub_watcher.remote_config import settings_dict
from data_hub_watcher.state import AppliedConfig, StateDB
from data_hub_watcher.uploader import CantReadYet


@pytest.fixture
def client() -> MagicMock:
    return MagicMock(name="DataHubClient")


@pytest.fixture
def uploader_class(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, client: MagicMock) -> MagicMock:
    """Stub the config, client, state folder and `Uploader`, and return the `Uploader` class."""
    watch_dir = tmp_path / "data"
    watch_dir.mkdir()
    (watch_dir / "RUN001_sample.csv").write_text("a,b\n1,2\n")
    cfg = RunningConfig(
        version=1,
        environment="staging",
        api_base_urls={"staging": "https://staging.example.test/api/v1"},
        watcher_ids={"staging": "w-test"},
        instrument=InstrumentConfig(
            id="test-instrument",
            watch_directory=watch_dir,
            file_patterns=["*.csv"],
            upload_parallelism=6,
            run_detection=RunDetectionConfig(pattern=r"^([^_]+)", recursive=False),
        ),
    )
    config_path = tmp_path / "config.yaml"
    save_config(cfg.connection(), config_path)
    # The settings, where the watcher keeps them once it has run.
    db = StateDB(tmp_path / "watcher-staging.db")
    try:
        db.record_applied_config(AppliedConfig("w-test", 1, settings_dict(cfg.instrument)))
    finally:
        db.close()

    client.get_instrument.return_value = MagicMock(status="active")
    client.get_upload_queue.return_value = UploadQueueResponse(
        files=[
            UploadQueueFile(
                id=1,
                instrument_id="test-instrument",
                run_id="RUN001",
                filename="RUN001_sample.csv",
                relative_path="RUN001_sample.csv",
            )
        ]
    )
    uploader_class = MagicMock()
    uploader_class.return_value._upload_single.return_value = True

    monkeypatch.setattr(cli_module, "resolve_config_path", lambda _override: config_path)
    monkeypatch.setattr(cli_module, "load_env", lambda *a, **k: None)
    monkeypatch.setattr(cli_module, "_make_client", lambda *a, **k: client)
    # Keep the state database out of the real `~/.data-hub`.
    monkeypatch.setattr(cli_module, "state_db_dir", lambda _path, *, service: tmp_path)
    monkeypatch.setattr(cli_module, "Uploader", uploader_class)
    return uploader_class


def _upload(*extra: str) -> Result:
    return CliRunner().invoke(cli_module.cli, ["upload", *extra])


def _stop_event(uploader_class: MagicMock) -> threading.Event:
    stop_event = uploader_class.call_args.kwargs["stop_event"]
    assert isinstance(stop_event, threading.Event)
    return stop_event


class TestUploadCommand:
    def test_the_settings_of_an_old_config_file_are_used_until_the_watcher_moves_them(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        (tmp_path / "watcher-staging.db").unlink()
        config_path = tmp_path / "config.yaml"
        data = yaml.safe_load(config_path.read_text())
        data["instrument"].update(
            watch_directory=str(tmp_path / "data"),
            file_patterns=["*.csv"],
            upload_parallelism=3,
            run_detection={"pattern": r"^([^_]+)", "recursive": False},
        )
        config_path.write_text(yaml.safe_dump(data))

        result = _upload()

        assert result.exit_code == 0, result.output
        assert uploader_class.call_args.kwargs["upload_parallelism"] == 3

    def test_before_the_first_start_the_latest_settings_in_data_hub_are_used(
        self, tmp_path: Path, uploader_class: MagicMock, client: MagicMock
    ) -> None:
        # `init` sent the settings as revision 1, and the watcher hasn't started since.
        (tmp_path / "watcher-staging.db").unlink()
        client.list_config_revisions.return_value = [
            ConfigRevisionResponse(
                revision=1,
                source="pc",
                status="pending",
                settings={
                    "watch_directory": str(tmp_path / "data"),
                    "file_patterns": ["*.csv"],
                    "run_detection": {"pattern": r"^([^_]+)", "recursive": False},
                    "upload_mode": "auto",
                    "stability_period_seconds": 5,
                    "max_stability_wait_seconds": 300,
                    "upload_parallelism": 2,
                },
            )
        ]

        result = _upload()

        assert result.exit_code == 0, result.output
        assert uploader_class.call_args.kwargs["upload_parallelism"] == 2

    def test_with_no_settings_anywhere_there_is_nothing_to_upload_from(
        self, tmp_path: Path, uploader_class: MagicMock, client: MagicMock
    ) -> None:
        (tmp_path / "watcher-staging.db").unlink()
        client.list_config_revisions.return_value = []

        result = _upload()

        assert result.exit_code == 1
        assert "no settings on this PC or in Data Hub yet" in result.output
        assert "config edit" in result.output
        uploader_class.assert_not_called()

    def test_one_file_upload_passes_the_parallelism_and_a_stop_event(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        file_path = tmp_path / "data" / "RUN001_sample.csv"

        result = _upload("--file", str(file_path), "--run-id", "RUN001")

        assert result.exit_code == 0, result.output
        assert uploader_class.call_args.kwargs["upload_parallelism"] == 6
        assert not _stop_event(uploader_class).is_set()

    def test_queue_upload_passes_the_parallelism_and_a_stop_event(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        result = _upload()

        assert result.exit_code == 0, result.output
        assert uploader_class.call_args.kwargs["upload_parallelism"] == 6
        assert not _stop_event(uploader_class).is_set()
        uploader_class.return_value.poll_upload_queue.assert_called_once_with()

    def test_ctrl_c_during_a_one_file_upload_sets_the_stop_event(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        uploader_class.return_value._upload_single.side_effect = KeyboardInterrupt
        file_path = tmp_path / "data" / "RUN001_sample.csv"

        result = _upload("--file", str(file_path), "--run-id", "RUN001")

        assert result.exit_code == 1
        assert _stop_event(uploader_class).is_set()

    def test_a_file_that_cant_be_read_yet_is_reported_without_a_traceback(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        file_path = tmp_path / "data" / "RUN001_sample.csv"
        uploader_class.return_value._upload_single.side_effect = CantReadYet(
            file_path, "[Errno 13] Permission denied"
        )

        result = _upload("--file", str(file_path), "--run-id", "RUN001")

        # No traceback: a one-shot upload has nothing that waits and retries, so it says why.
        assert result.exit_code == 1
        assert "Can't read RUN001_sample.csv yet: [Errno 13] Permission denied" in result.output
        assert result.exception is None or isinstance(result.exception, SystemExit)

    def test_ctrl_c_during_a_queue_upload_sets_the_stop_event(
        self, tmp_path: Path, uploader_class: MagicMock
    ) -> None:
        uploader_class.return_value.poll_upload_queue.side_effect = KeyboardInterrupt

        result = _upload()

        assert result.exit_code == 1
        assert _stop_event(uploader_class).is_set()

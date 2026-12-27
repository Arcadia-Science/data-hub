"""Tests for `data-hub-watcher init`: an instrument that already has a watcher, and sending
the settings to Data Hub as revision 1 (watcher 1.5.0).

Network and credential side effects are mocked, as in `test_cli_set_environment.py`:
`_make_client` returns a `MagicMock`, and `load_env` / `save_api_key` are stubbed so the
tests never touch the real `~/.data-hub`. The watcher's state database is under `tmp_path`.
"""

from __future__ import annotations
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
from click.testing import CliRunner

from data_hub_watcher import cli as cli_module
from data_hub_watcher.api_client import ApiError
from data_hub_watcher.constants import state_db_path
from data_hub_watcher.models import ApiErrorDetail
from data_hub_watcher.runtime import StartupRow, startup_row
from data_hub_watcher.state import AppliedConfig, StateDB


@pytest.fixture
def fake_client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> MagicMock:
    monkeypatch.setattr(cli_module, "load_env", lambda *a, **k: None)
    monkeypatch.setattr(cli_module, "save_api_key", lambda *a, **k: tmp_path / ".env")
    monkeypatch.setattr(cli_module, "env_file_path", lambda _env: tmp_path / "missing.env")
    monkeypatch.setattr(cli_module, "state_db_dir", lambda _path, *, service: tmp_path / "state")
    monkeypatch.delenv("DATA_HUB_API_KEY", raising=False)

    client = MagicMock()
    client.list_instruments.return_value = [
        MagicMock(
            id="plate-reader-a",
            status="active",
            display_name="Plate Reader A",
            file_patterns=["*.csv"],
        )
    ]
    client.register_watcher.side_effect = ApiError("conflict", status_code=409)
    monkeypatch.setattr(cli_module, "_make_client", lambda *a, **k: client)
    return client


def test_init_409_names_the_watcher_page_and_stays_plain_ascii(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_path = tmp_path / "config.yaml"
    monkeypatch.setattr(cli_module, "resolve_config_path", lambda _override: config_path)
    watch_dir = tmp_path / "data"
    watch_dir.mkdir()
    answers = [
        "staging",  # Environment
        "https://datahub.example.test/api/v1",  # API base URL
        "dhub_test_key",  # API key
        "1",  # the existing instrument
        str(watch_dir),  # watch directory
        "",  # file patterns: the instrument's
        "1",  # run detection preset
        "",  # watch subdirectories: the default
        "",  # stability period: the default
        "",  # upload mode: the default
    ]

    result = CliRunner().invoke(cli_module.cli, ["init"], input="\n".join(answers) + "\n")

    assert result.exit_code != 0, result.output
    assert "Instrument 'plate-reader-a' already has an active watcher" in result.output
    assert "https://datahub.example.test/instruments/plate-reader-a/watcher" in result.output
    assert "Deregister from its actions menu" in result.output
    # A Windows console on a legacy code page can't always print more than ASCII, so the
    # guidance itself (the message after the "Error:" prefix) stays plain.
    guidance = result.output.split("Error:", 1)[1]
    assert guidance.isascii(), guidance
    # The refused PC writes no config.
    assert not config_path.exists()


def _registered(fake_client: MagicMock) -> MagicMock:
    """Let the registration succeed, as for a PC with no other watcher."""
    fake_client.register_watcher.side_effect = None
    fake_client.register_watcher.return_value = MagicMock(watcher_id="watcher-1")
    return fake_client


def _run_init(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, str]:
    config_path = tmp_path / "config.yaml"
    monkeypatch.setattr(cli_module, "resolve_config_path", lambda _override: config_path)
    watch_dir = tmp_path / "data"
    watch_dir.mkdir()
    answers = [
        "staging",
        "https://datahub.example.test/api/v1",
        "dhub_test_key",
        "1",
        str(watch_dir),
        "",
        "1",
        "",
        "",
        "",
    ]
    result = CliRunner().invoke(cli_module.cli, ["init"], input="\n".join(answers) + "\n")
    assert result.exit_code == 0, result.output
    return config_path, watch_dir, result.output


def test_init_sends_the_settings_as_revision_1_and_keeps_them_out_of_the_file(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _registered(fake_client)
    client.create_pc_config_revision.return_value = MagicMock(revision=1)

    config_path, watch_dir, output = _run_init(tmp_path, monkeypatch)

    client.create_pc_config_revision.assert_called_once()
    watcher_id, base, settings = client.create_pc_config_revision.call_args.args
    assert (watcher_id, base) == ("watcher-1", None)
    assert settings["watch_directory"] == str(watch_dir)
    assert settings["file_patterns"] == ["*.csv"]
    assert "Settings sent to Data Hub as revision 1." in output
    text = config_path.read_text(encoding="utf-8")
    assert "watch_directory" not in text
    assert "plate-reader-a" in text


def _record(tmp_path: Path) -> AppliedConfig | None:
    """The record of the applied settings in the staging state database, if there is one."""
    db_path = state_db_path(tmp_path / "state", "staging")
    if not db_path.exists():
        return None
    db = StateDB(db_path)
    try:
        return db.applied_config()
    finally:
        db.close()


def test_init_that_sends_the_settings_keeps_none_on_the_pc(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The first start takes revision 1 from Data Hub. A record would send them again.
    client = _registered(fake_client)
    client.create_pc_config_revision.return_value = MagicMock(revision=1)

    _run_init(tmp_path, monkeypatch)

    assert _record(tmp_path) is None


def test_init_that_cannot_send_the_settings_keeps_them_for_the_first_start(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _registered(fake_client)
    client.create_pc_config_revision.side_effect = ApiError("Connection error", status_code=0)

    config_path, _, output = _run_init(tmp_path, monkeypatch)

    assert "could not send the settings to Data Hub: Connection error" in output
    assert "They are saved on this PC, and the watcher sends them when it starts." in output
    assert "Setup complete" in output
    assert "watcher-1" in config_path.read_text(encoding="utf-8")
    # The settings it tried to send are on the PC, with no revision, so the first start sends
    # them again (row RESEND) instead of waiting for settings.
    [sent] = [c.args[2] for c in client.create_pc_config_revision.call_args_list]
    record = _record(tmp_path)
    assert record is not None and record.unsent_since is not None
    assert datetime.now(timezone.utc) - record.unsent_since < timedelta(minutes=5)
    assert record == AppliedConfig("watcher-1", None, sent, None, record.unsent_since)
    assert startup_row(False, record) is StartupRow.RESEND


def test_a_record_kept_by_init_survives_an_earlier_registrations_state(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The PC ran a watcher before, which was deregistered. Its state database is still there.
    db = StateDB(state_db_path(tmp_path / "state", "staging"))
    db.claim_config_revisions("old-watcher")
    db.record_applied_config(AppliedConfig("old-watcher", 7, {"watch_directory": "/old"}))
    db.close()
    client = _registered(fake_client)
    client.create_pc_config_revision.side_effect = ApiError("Connection error", status_code=0)

    _run_init(tmp_path, monkeypatch)

    # The new watcher's claim at its first start keeps the record init stored.
    db = StateDB(state_db_path(tmp_path / "state", "staging"))
    try:
        assert db.claim_config_revisions("watcher-1") is False
        record = db.applied_config()
    finally:
        db.close()
    assert record is not None
    assert (record.watcher_id, record.revision) == ("watcher-1", None)


def test_init_whose_settings_data_hub_refuses_says_to_change_them(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _registered(fake_client)
    client.create_pc_config_revision.side_effect = ApiError(
        "Invalid settings",
        status_code=400,
        detail=ApiErrorDetail(code="VALIDATION_ERROR", message="Invalid settings"),
    )

    _, _, output = _run_init(tmp_path, monkeypatch)

    assert "could not send the settings to Data Hub: Invalid settings" in output
    assert "Run `data-hub-watcher config edit` to change them." in output
    # Sending them again would be refused the same way.
    assert _record(tmp_path) is None


def test_init_checks_the_settings_before_registering(
    tmp_path: Path, fake_client: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _registered(fake_client)
    original = cli_module._prompt_settings

    def too_many_uploads(*args: Any, **kwargs: Any) -> dict[str, Any]:
        return {**original(*args, **kwargs), "upload_parallelism": 99}

    monkeypatch.setattr(cli_module, "_prompt_settings", too_many_uploads)
    config_path = tmp_path / "config.yaml"
    monkeypatch.setattr(cli_module, "resolve_config_path", lambda _override: config_path)
    watch_dir = tmp_path / "data"
    watch_dir.mkdir()
    answers = ["staging", "https://datahub.example.test/api/v1", "dhub_test_key", "1"]
    answers += [str(watch_dir), "", "1", "", "", ""]

    result = CliRunner().invoke(cli_module.cli, ["init"], input="\n".join(answers) + "\n")

    assert result.exit_code == 1, result.output
    assert "These settings aren't valid: upload_parallelism" in result.output
    client.register_watcher.assert_not_called()
    assert not config_path.exists()

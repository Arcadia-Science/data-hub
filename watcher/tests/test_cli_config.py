"""Tests for `config edit`, `config show` and `config validate` (watcher 1.5.0).

From 1.5.0 the settings live in Data Hub, not in config.yaml. `config edit` sends a change
as a config revision and waits for the watcher to apply it (machine F in
`docs/developer/watcher.md`). Each way it can end has its own exit code (`ConfigEditExit`).
"""

from __future__ import annotations
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
import yaml
from click.testing import CliRunner, Result

from data_hub_watcher import cli as cli_module
from data_hub_watcher.api_client import ApiError
from data_hub_watcher.config_io import save_config
from data_hub_watcher.constants import ConfigEditExit
from data_hub_watcher.models import (
    ApiErrorDetail,
    ConfigRevisionResponse,
    InstrumentIdentity,
    PcConfigRevisionCreated,
    WatcherConfig,
)
from data_hub_watcher.state import AppliedConfig, StateDB

WATCHER_ID = "w-staging"


def _settings(watch_dir: Path, **overrides: Any) -> dict[str, Any]:
    settings: dict[str, Any] = {
        "watch_directory": str(watch_dir.resolve()),
        "file_patterns": ["*.csv"],
        "run_detection": {"pattern": r"^([^_]+)", "recursive": False},
        "upload_mode": "auto",
        "stability_period_seconds": 5,
        "max_stability_wait_seconds": 1800,
        "upload_parallelism": 2,
    }
    settings.update(overrides)
    return settings


def _revision(
    number: int, settings: dict[str, Any], status: str = "applied", **extra: Any
) -> ConfigRevisionResponse:
    return ConfigRevisionResponse(
        revision=number,
        source=extra.pop("source", "pc"),
        status=status,
        settings=settings,
        created_at=extra.pop("created_at", datetime.now(timezone.utc)),
        **extra,
    )


class _Hub:
    """Data Hub's config revisions for the test watcher, behind a mocked client.

    `create_pc_config_revision` saves a pending revision. `after_create` then decides what
    each later read of the list shows, as the watcher would have changed it.
    """

    def __init__(self, revisions: list[ConfigRevisionResponse]) -> None:
        self.revisions = revisions
        self.watcher_status = "watching"
        self.created: list[tuple[int | None, dict[str, Any]]] = []
        self.outcome: str | None = "applied"
        self.status_reason: str | None = None
        self.client = MagicMock(name="DataHubClient")
        self.client.list_config_revisions.side_effect = self._list
        self.client.create_pc_config_revision.side_effect = self._create

    def _list(self, watcher_id: str, *, limit: int | None = None) -> list[ConfigRevisionResponse]:
        return list(self.revisions)

    def _create(
        self, watcher_id: str, base: int | None, settings: dict[str, Any]
    ) -> PcConfigRevisionCreated:
        self.created.append((base, settings))
        number = (self.revisions[0].revision if self.revisions else 0) + 1
        final = self.outcome or "pending"
        mine = _revision(number, settings, final, status_reason=self.status_reason)
        self.revisions.insert(0, mine)
        if final == "superseded":
            self.revisions.insert(0, _revision(number + 1, settings, "pending", source="web"))
        return PcConfigRevisionCreated(
            revision=number, status="pending", watcher_status=self.watcher_status
        )


@pytest.fixture
def watch_dir(tmp_path: Path) -> Path:
    path = tmp_path / "data"
    path.mkdir()
    return path


@pytest.fixture
def config_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A config.yaml with only the connection fields, the way watcher 1.5.0 writes it."""
    path = tmp_path / "config.yaml"
    save_config(
        WatcherConfig(
            version=1,
            environment="staging",
            api_base_urls={"staging": "https://staging.example.test/api/v1"},
            watcher_ids={"staging": WATCHER_ID},
            instrument=InstrumentIdentity(id="test-instrument"),
        ),
        path,
    )
    monkeypatch.setattr(cli_module, "resolve_config_path", lambda _override: path)
    monkeypatch.setattr(cli_module, "load_env", lambda *a, **k: None)
    # The state database the watcher keeps beside it, and no Windows service.
    monkeypatch.setattr(cli_module, "state_db_dir", lambda _path, *, service: tmp_path)
    monkeypatch.setattr(cli_module, "_installed_service_config", lambda: None)
    monkeypatch.setattr(cli_module, "_prompt_run_detection", lambda *a, **k: (r"^([^_]+)", False))
    monkeypatch.setattr(cli_module, "CONFIG_EDIT_POLL_SECONDS", 0)
    return path


def _store_record(tmp_path: Path, record: AppliedConfig, *, seen: int = 0) -> None:
    """Store *record*, and *seen* as the highest revision the watcher has seen."""
    db = StateDB(tmp_path / "watcher-staging.db")
    try:
        db.record_applied_config(record)
        db.record_config_revision_seen(seen)
    finally:
        db.close()


def _use(monkeypatch: pytest.MonkeyPatch, hub: _Hub) -> None:
    monkeypatch.setattr(cli_module, "_make_client", lambda *a, **k: hub.client)


def _edit(*answers: str) -> Result:
    """Run `config edit`, answering its prompts in order, an empty answer for the rest.

    The prompts: environment, watch folder, file patterns, stability period, upload mode,
    longest wait, parallel uploads.
    """
    answers_in_full = [*answers, *[""] * (7 - len(answers))]
    return CliRunner().invoke(
        cli_module.cli, ["config", "edit"], input="\n".join(answers_in_full) + "\n"
    )


class TestConfigEditOutcomes:
    """Each way `config edit` ends, with its message and exit code."""

    def test_applied(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit("", "", "*.csv,*.txt")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "The watcher applied revision 4" in result.output
        # Based on the newest revision, with the settings that weren't changed kept.
        assert hub.created == [(3, _settings(watch_dir, file_patterns=["*.csv", "*.txt"]))]

    def test_nothing_changed_sends_nothing(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit()

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "Nothing changed, so nothing was sent" in result.output
        assert hub.created == []

    def test_watcher_not_running(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.watcher_status = "stopped"
        hub.outcome = None
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.WATCHER_NOT_RUNNING, result.output
        assert "Saved as revision 4" in result.output
        assert "applies the change when it next starts" in result.output
        # It doesn't wait for a watcher that isn't running.
        assert hub.client.list_config_revisions.call_count == 1

    def test_still_pending(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(cli_module, "CONFIG_EDIT_WAIT_SECONDS", 0)
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.outcome = None
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.STILL_PENDING, result.output
        assert "Revision 4 is still waiting for the watcher" in result.output

    def test_superseded(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.outcome = "superseded"
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.SUPERSEDED, result.output
        assert "Revision 4 was replaced by revision 5 (a change saved in Data Hub)" in (
            result.output
        )

    def test_rejected(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.outcome = "rejected"
        hub.status_reason = "watch_directory not found: X:/gone"
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.REJECTED, result.output
        assert "The watcher rejected revision 4: watch_directory not found: X:/gone" in (
            result.output
        )

    def test_stale_base(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.client.create_pc_config_revision.side_effect = ApiError(
            "Someone changed the settings after this edit started.",
            status_code=409,
            detail=ApiErrorDetail(
                code="CONFLICT",
                message="Someone changed the settings after this edit started.",
                details={"reason": "stale_revision", "latest_revision": 4},
            ),
        )
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.STALE_BASE, result.output
        assert "revision 4 is the latest now" in result.output
        assert "Nothing was saved" in result.output

    def test_invalid_from_data_hub(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.client.create_pc_config_revision.side_effect = ApiError(
            "run_detection.pattern: Invalid regex", status_code=400
        )
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.INVALID, result.output
        assert "Data Hub refused the settings: run_detection.pattern: Invalid regex" in (
            result.output
        )

    def test_invalid_typed_value(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)
        many = ",".join(f"*.x{i}" for i in range(51))

        result = _edit("", "", many)

        assert result.exit_code == ConfigEditExit.INVALID, result.output
        assert "at most 50 file patterns" in result.output
        assert hub.created == []

    def test_folder_missing(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit("", str(tmp_path / "typo"))

        assert result.exit_code == ConfigEditExit.FOLDER_MISSING, result.output
        assert "watch_directory not found" in result.output
        assert hub.created == []

    def test_an_unreachable_data_hub_is_an_ordinary_error(
        self, config_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([])
        hub.client.list_config_revisions.side_effect = ApiError("down", status_code=0)
        _use(monkeypatch, hub)

        result = _edit()

        assert result.exit_code == 1
        assert "Cannot reach Data Hub" in result.output


class TestConfigEditLostReply:
    """Data Hub's reply to the save was lost, so the command looks for the revision itself."""

    @staticmethod
    def _lose_the_reply(hub: _Hub, error: Exception, *, saved: bool) -> None:
        def create(watcher_id: str, base: int | None, settings: dict[str, Any]) -> None:
            if saved:
                hub._create(watcher_id, base, settings)
            raise error

        hub.client.create_pc_config_revision.side_effect = create

    @pytest.mark.parametrize(
        "error",
        [
            ApiError("Request timed out", read_timed_out=True),
            ApiError("Connection error: reset"),
            ApiError("bad gateway", status_code=502),
            ValueError("not JSON"),
        ],
        ids=["read-timeout", "dropped", "5xx", "unreadable"],
    )
    def test_a_saved_change_is_waited_for(
        self,
        config_path: Path,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        error: Exception,
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        self._lose_the_reply(hub, error, saved=True)
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "Saved as revision 4" in result.output
        assert "The watcher applied revision 4" in result.output

    def test_a_saved_change_for_a_stopped_watcher_applies_at_its_next_start(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.outcome = None
        hub.client.get_watcher_status.return_value = "stopped"
        self._lose_the_reply(hub, ApiError("Connection error: reset"), saved=True)
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.WATCHER_NOT_RUNNING, result.output
        assert "Data Hub shows it as stopped" in result.output

    def test_a_status_that_cant_be_read_waits_for_the_result(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(cli_module, "CONFIG_EDIT_WAIT_SECONDS", 0)
        hub = _Hub([_revision(3, _settings(watch_dir))])
        hub.outcome = None
        hub.client.get_watcher_status.side_effect = ApiError("down")
        self._lose_the_reply(hub, ApiError("Connection error: reset"), saved=True)
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.STILL_PENDING, result.output

    @pytest.mark.parametrize(
        "error",
        [ApiError("Connection error: reset"), ApiError("oops", status_code=500), ValueError("x")],
        ids=["dropped", "5xx", "unreadable"],
    )
    def test_a_change_that_was_not_saved_says_so(
        self,
        config_path: Path,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        error: Exception,
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        self._lose_the_reply(hub, error, saved=False)
        # A change from someone else, and an older one from this PC, are not this save.
        mine = _settings(watch_dir, file_patterns=["*.txt"])
        hub.revisions = [
            _revision(3, _settings(watch_dir)),
            _revision(2, mine, "superseded"),
        ]
        _use(monkeypatch, hub)
        lose = hub.client.create_pc_config_revision.side_effect

        def someone_else_saves(*args: Any) -> None:
            hub.revisions.insert(0, _revision(4, mine, "pending", source="web"))
            lose(*args)

        hub.client.create_pc_config_revision.side_effect = someone_else_saves

        result = _edit("", "", "*.txt")

        assert result.exit_code == 1, result.output
        assert "Could not send the settings to Data Hub" in result.output
        assert "Nothing was saved" in result.output

    def test_after_a_read_timeout_it_may_still_be_saved(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        self._lose_the_reply(hub, ApiError("timed out", read_timed_out=True), saved=False)
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == 1, result.output
        assert "Data Hub may still save it" in result.output
        assert "Nothing was saved" not in result.output

    @pytest.mark.parametrize("unread", [ApiError("down"), ValueError("not JSON")])
    def test_when_the_revisions_cant_be_read_either_it_may_have_been_saved(
        self,
        config_path: Path,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        unread: Exception,
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        self._lose_the_reply(hub, ApiError("Connection error: reset"), saved=True)
        hub.client.list_config_revisions.side_effect = [hub._list(WATCHER_ID), unread]
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == 1, result.output
        assert "It may have been saved" in result.output
        assert "config show" in result.output

    def test_an_answer_that_refuses_the_request_is_not_a_lost_reply(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        self._lose_the_reply(hub, ApiError("forbidden", status_code=403), saved=False)
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == 1, result.output
        assert "Could not send the settings to Data Hub: forbidden" in result.output
        assert hub.client.list_config_revisions.call_count == 1

    @pytest.mark.parametrize("error", [ApiError("reset"), ValueError("not JSON")])
    def test_a_failed_read_during_the_wait_is_tried_again(
        self,
        config_path: Path,
        watch_dir: Path,
        monkeypatch: pytest.MonkeyPatch,
        error: Exception,
    ) -> None:
        hub = _Hub([_revision(3, _settings(watch_dir))])
        reads = iter([None, error, None])

        def list_revisions(*_args: Any, **_kwargs: Any) -> list[ConfigRevisionResponse]:
            failure = next(reads)
            if failure is not None:
                raise failure
            return hub._list(WATCHER_ID)

        hub.client.list_config_revisions.side_effect = list_revisions
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "The watcher applied revision 4" in result.output


class TestConfigEditStartingPoint:
    """Which settings `config edit` offers as the current ones."""

    def test_a_pending_revision_wins_over_the_applied_one(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub(
            [
                _revision(4, _settings(watch_dir, upload_mode="manual"), "pending"),
                _revision(3, _settings(watch_dir)),
            ]
        )
        _use(monkeypatch, hub)

        result = _edit()

        assert "Nothing changed" in result.output
        assert "Upload mode (auto, manual) [manual]" in result.output

    def test_with_no_revisions_the_watchers_own_settings(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, None, _settings(watch_dir)))
        hub = _Hub([])
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        # The first revision: based on none.
        assert hub.created == [(None, _settings(watch_dir, file_patterns=["*.txt"]))]

    def test_settings_only_on_the_pc_are_sent_even_unchanged(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # `init` couldn't send them, and Data Hub has none. Pressing Enter sends them.
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, None, _settings(watch_dir)))
        hub = _Hub([])
        _use(monkeypatch, hub)

        result = _edit()

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "Nothing changed" not in result.output
        assert hub.created == [(None, _settings(watch_dir))]

    def test_settings_data_hub_refused_win_over_an_older_applied_revision(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The watcher runs the refused settings, so they are the ones to fix.
        refused = _settings(watch_dir, file_patterns=["*.raw"])
        record = AppliedConfig(WATCHER_ID, None, refused, "Too many patterns")
        _store_record(tmp_path, record, seen=3)
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit()

        assert "Data Hub refused the settings on this PC" in result.output
        assert result.output.index("Too many patterns") < result.output.index("Watch directory")
        assert "File patterns (comma-separated) [*.raw]" in result.output
        # Pressing Enter through sends them: Data Hub doesn't have them.
        assert "Nothing changed" not in result.output
        assert hub.created == [(3, refused)]

    def test_a_revision_applied_after_the_refusal_wins_over_the_refused_settings(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The watcher switches to revision 4 when it starts, because it hasn't seen it yet.
        refused = _settings(watch_dir, file_patterns=["*.raw"])
        record = AppliedConfig(WATCHER_ID, None, refused, "Too many patterns")
        _store_record(tmp_path, record, seen=3)
        hub = _Hub([_revision(4, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit()

        assert "Data Hub refused" not in result.output
        assert "File patterns (comma-separated) [*.csv]" in result.output
        assert "Nothing changed" in result.output

    def test_a_pending_revision_wins_over_settings_data_hub_refused(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        refused = _settings(watch_dir, file_patterns=["*.raw"])
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, None, refused, "Too many patterns"))
        hub = _Hub([_revision(3, _settings(watch_dir), "pending")])
        _use(monkeypatch, hub)

        result = _edit()

        assert "Data Hub refused" not in result.output
        assert "Nothing changed" in result.output

    def test_an_out_of_date_copy_of_unsent_settings_does_not_win(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The settings were stored in two state databases, and revision 3 came later.
        now = datetime.now(timezone.utc)
        unsent = _settings(watch_dir, file_patterns=["*.raw"])
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, None, unsent, unsent_since=now))
        later = now + timedelta(minutes=1)
        hub = _Hub([_revision(3, _settings(watch_dir), created_at=later)])
        _use(monkeypatch, hub)

        result = _edit()

        assert "File patterns (comma-separated) [*.csv]" in result.output
        assert "Nothing changed" in result.output

    def test_going_back_to_the_applied_settings_is_sent(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The watcher runs settings Data Hub refused, so the ones it last applied are a change.
        refused = _settings(watch_dir, file_patterns=["*.raw"])
        record = AppliedConfig(WATCHER_ID, None, refused, "Too many patterns")
        _store_record(tmp_path, record, seen=3)
        hub = _Hub([_revision(3, _settings(watch_dir))])
        _use(monkeypatch, hub)

        result = _edit("", "", "*.csv")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert "Nothing changed" not in result.output
        assert hub.created == [(3, _settings(watch_dir))]

    def test_a_folder_kept_with_enter_stays_as_it_was_typed(
        self, config_path: Path, watch_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The revision names the folder through a link. Sending its target would look like a
        # move to Data Hub, which cancels requested uploads.
        link = tmp_path / "link"
        link.symlink_to(watch_dir, target_is_directory=True)
        typed = {**_settings(watch_dir), "watch_directory": str(link)}
        hub = _Hub([_revision(3, typed)])
        _use(monkeypatch, hub)

        result = _edit("", "", "*.txt")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        assert hub.created == [(3, {**typed, "file_patterns": ["*.txt"]})]

    def test_a_rejected_latest_revision_is_the_base_and_the_applied_one_the_start(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Data Hub takes an edit based on its highest revision only, whatever its status.
        hub = _Hub(
            [
                _revision(5, _settings(watch_dir, upload_mode="manual"), "rejected"),
                _revision(4, _settings(watch_dir), "superseded"),
                _revision(3, _settings(watch_dir, file_patterns=["*.txt"])),
            ]
        )
        _use(monkeypatch, hub)

        result = _edit("", "", "", "", "manual")

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        # It started from revision 3, the applied one, and sent the change based on 5.
        assert "File patterns (comma-separated) [*.txt]" in result.output
        sent = _settings(watch_dir, file_patterns=["*.txt"], upload_mode="manual")
        assert hub.created == [(5, sent)]

    def test_with_nothing_anywhere_every_setting_is_asked_for(
        self, config_path: Path, watch_dir: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hub = _Hub([])
        _use(monkeypatch, hub)

        result = _edit("", str(watch_dir))

        assert result.exit_code == ConfigEditExit.APPLIED, result.output
        (base, settings), *_ = hub.created
        assert base is None
        assert settings["watch_directory"] == str(watch_dir.resolve())
        assert settings["file_patterns"] == ["*.*"]


class TestConfigShow:
    def test_shows_the_recorded_settings_and_their_revision(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, 3, _settings(watch_dir)))

        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert result.exit_code == 0, result.output
        assert "Settings (config revision 3)" in result.output
        assert str(watch_dir.resolve()) in result.output

    def test_says_when_data_hub_refused_them(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(
            tmp_path, AppliedConfig(WATCHER_ID, None, _settings(watch_dir), "Too many patterns")
        )

        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert "not in Data Hub: it refused them" in result.output
        assert "Too many patterns" in result.output

    def test_an_old_config_file_still_holding_them(
        self, config_path: Path, watch_dir: Path
    ) -> None:
        data = yaml.safe_load(config_path.read_text())
        data["instrument"].update(_settings(watch_dir))
        config_path.write_text(yaml.safe_dump(data))

        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert result.exit_code == 0, result.output
        assert "still in the config file" in result.output

    def test_an_old_config_file_written_again_after_a_rollback_wins_over_the_record(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        # This version moved the settings, then an older watcher ran on settings put back in
        # the file, and wrote its own keys. The watcher's next start moves the file's again.
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, 3, _settings(watch_dir)))
        db = StateDB(tmp_path / "watcher-staging.db")
        db.set_meta("config_synced_checksum", "sha256:old")
        db.close()
        data = yaml.safe_load(config_path.read_text())
        data["instrument"].update(_settings(watch_dir, upload_mode="manual"))
        config_path.write_text(yaml.safe_dump(data))

        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert result.exit_code == 0, result.output
        assert "still in the config file" in result.output
        assert "config revision 3" not in result.output

    def test_no_settings_yet(self, config_path: Path) -> None:
        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert result.exit_code == 0, result.output
        assert "none on this PC yet" in result.output

    def test_another_watchers_record_is_not_shown(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(tmp_path, AppliedConfig("w-old", 3, _settings(watch_dir)))

        result = CliRunner().invoke(cli_module.cli, ["config", "show"])

        assert "none on this PC yet" in result.output


class TestConfigOpen:
    def test_is_gone(self, config_path: Path) -> None:
        result = CliRunner().invoke(cli_module.cli, ["config", "open"])

        assert result.exit_code == 2
        assert "No such command 'open'" in result.output


class TestConfigValidate:
    def test_reports_a_missing_watch_folder(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, 3, _settings(watch_dir)))
        watch_dir.rmdir()

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        assert result.exit_code != 0
        assert "watch_directory not found" in result.output
        assert "wait" in result.output

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("version: 1\n".encode("utf-16"), "UTF-8"),
            (b"1: a\n", "Config validation failed"),
        ],
        ids=["utf16-file", "key-that-is-not-a-string"],
    )
    def test_reports_a_file_it_cannot_load_instead_of_crashing(
        self, config_path: Path, raw: bytes, expected: str
    ) -> None:
        config_path.write_bytes(raw)

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        # A ClickException is printed as "Error: ..." and exits 1. Any other exception would
        # reach the runner as the result's exception, with a traceback.
        assert result.exit_code == 1
        assert isinstance(result.exception, SystemExit)
        assert expected in result.output

    def test_valid_config_passes(self, config_path: Path, watch_dir: Path, tmp_path: Path) -> None:
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, 3, _settings(watch_dir)))

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        assert result.exit_code == 0, result.output
        assert "Config is valid" in result.output
        assert "Settings checked: revision 3" in result.output
        assert "still waiting in Data Hub isn't checked" in result.output

    def test_says_when_the_settings_are_only_on_this_pc(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(tmp_path, AppliedConfig(WATCHER_ID, None, _settings(watch_dir)))

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        assert result.exit_code == 0, result.output
        assert "the ones on this PC, which are not in Data Hub" in result.output

    def test_says_when_the_settings_are_in_an_old_config_file(
        self, config_path: Path, watch_dir: Path
    ) -> None:
        data = yaml.safe_load(config_path.read_text())
        data["instrument"].update(_settings(watch_dir))
        config_path.write_text(yaml.safe_dump(data))

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        assert result.exit_code == 0, result.output
        assert "Settings checked: the ones in the config file" in result.output

    def test_no_settings_yet_fails(self, config_path: Path) -> None:
        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        assert result.exit_code == 1
        assert "no settings on this PC yet" in result.output

    def test_warns_when_data_hub_refused_the_settings(
        self, config_path: Path, watch_dir: Path, tmp_path: Path
    ) -> None:
        _store_record(
            tmp_path,
            AppliedConfig(
                WATCHER_ID,
                None,
                _settings(watch_dir, file_patterns=[f"*.x{i}" for i in range(51)]),
                "file_patterns: at most 50",
            ),
        )

        result = CliRunner().invoke(cli_module.cli, ["config", "validate"])

        # The watcher runs them, so it still passes, with a warning.
        assert result.exit_code == 0, result.output
        assert "Config is valid" in result.output
        assert "Data Hub refused these settings (file_patterns: at most 50)" in result.output

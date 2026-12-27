"""Config revisions: settings changed in Data Hub or on the PC, applied by the running watcher.

From watcher 1.5.0 the settings live in Data Hub. ``config.yaml`` on the PC says only how to
reach it, and the watcher keeps a record of the settings it applied in its state database.

Code: ``runtime.py`` (``WatcherSupervisor``: ``apply_config_revision``, the in-process
rebuild, the waiting state), ``cli.py`` (``config edit``), ``remote_config.py``, ``state.py``
(the record and the ``meta`` bookkeeping); server side ``app/api/v1/watchers/[watcherId]/
config-revisions`` (including ``from-pc``) and ``lib/api/watcher-config``. Admin changes need
a token that lists ``watchers:admin``. Moving the settings out of an old ``config.yaml`` is
its own machine, ``settings_migration``.
"""

from __future__ import annotations

from e2e_support.catalog.model import Transition, covered, excluded

MACHINE = "config_sync"

TRANSITIONS: tuple[Transition, ...] = (
    # --- revisions from the web app ---------------------------------------------------------
    covered(
        MACHINE,
        "config.revision->editable_after_first_heartbeat",
        "The server refuses a config revision for a watcher whose version it does not know "
        "(registered, no heartbeat yet) or that is too old to support revisions, and "
        "accepts one once the watcher's first heartbeat has reported its version.",
    ),
    covered(
        MACHINE,
        "config.revision->applied",
        "An admin's revision reaches the watcher in a heartbeat reply, is checked, takes "
        "effect by rebuilding the runtime in the same process, is recorded on the PC, is "
        "reported `applied`, and shows up as the applied revision in the next heartbeat. "
        "Nothing is pushed back.",
    ),
    covered(
        MACHINE,
        "config.revision->applied_at_start",
        "A revision saved while the watcher was stopped is applied at the next start, "
        "before the monitor starts.",
    ),
    covered(
        MACHINE,
        "config.revision->applied_while_waiting",
        "A revision that fixes the watch folder takes a waiting watcher out of `waiting` "
        "without a restart.",
    ),
    covered(
        MACHINE,
        "config.revision->rejected_missing_folder",
        "A revision that changes the folder to one that is missing on the PC is rejected with "
        "a reason, the "
        "server stores `config_revision_rejected`, and the watcher keeps running with its "
        "old settings and does not fetch that revision again.",
    ),
    excluded(
        MACHINE,
        "config.revision->applied_with_folder_away",
        "A revision that leaves the watch folder alone is applied while that folder is "
        "missing, and the watcher waits for the folder with the new settings. A folder typed "
        "as a mapped drive or a link of the one that runs is the same folder.",
        "The folder check itself is shown by `config.revision->rejected_missing_folder`; "
        "TestSameFolderAway in test_config_revisions.py covers the folder that is away.",
    ),
    covered(
        MACHINE,
        "config.revision->no_rebuild_when_unchanged",
        "A revision equal to the running settings is recorded as applied without a rebuild: "
        "no new `watcher_started` event and the same process.",
    ),
    covered(
        MACHINE,
        "config.revision->result_retried",
        "A revision result the server did not receive is kept and sent after the next "
        "successful heartbeat, or first thing at the next start if the watcher was "
        "restarted in between.",
    ),
    covered(
        MACHINE,
        "config.folder_change->pending_uploads_cleared",
        "A revision that changes `watch_directory` drops the watcher's `pending_uploads` "
        "rows, which point into the old folder.",
    ),
    covered(
        MACHINE,
        "config.folder_change->queue_reverted",
        "When the watcher reports that revision as applied, the result route makes the "
        "server revert the instrument's queued uploads to `detected`, with an "
        "`upload_requests_cancelled` event (for a watcher that sends version 1.5.0 or later).",
    ),
    covered(
        MACHINE,
        "config.rebuild_same_folder->pending_uploads_kept",
        "A revision that leaves `watch_directory` alone rebuilds the runtime without "
        "dropping the watcher's `pending_uploads` rows: the new runtime retries them, and "
        "the upload finishes. (Only a folder change drops them: "
        "`config.folder_change->pending_uploads_cleared`.)",
    ),
    covered(
        MACHINE,
        "config.scope_widened->report_only_scan",
        "A revision that widens what matches (a new file pattern) reports files already on "
        "disk that only the new settings match as `detected` without uploading them, even "
        "in auto mode, while files written later follow `upload_mode`.",
    ),
    excluded(
        MACHINE,
        "config.rebuild->rolled_back_on_failure",
        "If the new runtime fails to start after the old loops stopped, the watcher starts "
        "the old settings again, keeps its record of them, and rejects the revision.",
        "It needs a fault inside the process after the teardown; test_config_revisions.py "
        "in watcher/tests covers it with a stubbed start.",
    ),
    # --- a record older than Data Hub's newest applied revision -------------------------------
    excluded(
        MACHINE,
        "config.newer_applied->switched_at_start",
        "A start whose record is older than Data Hub's newest applied revision, which another "
        "state database of the PC applied, switches to that revision and reports nothing. It "
        "finds the revision below a newer rejected or superseded one too.",
        "Needs a second state database or a restored one; TestCatchingUp in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "config.newer_applied->switched_while_running",
        "A heartbeat reply that announces such a revision makes a running watcher switch to "
        "it, with the rebuild, the roll-back and the report-only scan of a pending revision. A "
        "folder that is missing is waited for.",
        "Needs a second state database or a restored one; TestCatchingUp in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "config.newer_applied->kept_unrecorded_settings",
        "Settings that Data Hub refused or never got are kept when the applied revision was "
        "there before them.",
        "Needs a second state database or a restored one; TestCatchingUp in "
        "test_config_revisions.py covers it.",
    ),
    # --- changes made on the PC with `config edit` -------------------------------------------
    covered(
        MACHINE,
        "config.pc_edit->applied_while_running",
        "`config edit` sends the change through `from-pc` as a pending `pc` revision based on "
        "the latest one. The running watcher applies it like a change saved in Data Hub, "
        "without a restart, and the command says it was applied and exits 0.",
    ),
    covered(
        MACHINE,
        "config.pc_edit->applied_at_start",
        "`config edit` while the watcher is stopped saves the revision, says the watcher "
        "applies it when it next starts, and exits 4. The next start applies it.",
    ),
    covered(
        MACHINE,
        "config.pc_edit->rejected",
        "When the folder `config edit` checked is gone by the time the watcher applies the "
        "change, the watcher rejects the revision with the reason, and the command prints "
        "it and exits 7.",
    ),
    covered(
        MACHINE,
        "config.pc_edit->stale_base",
        "When someone saves a change in Data Hub while `config edit` is asking its "
        "questions, the server refuses the edit as `stale_revision`. Nothing is saved, and "
        "the command names the latest revision and exits 8.",
    ),
    covered(
        MACHINE,
        "config.pc_edit->superseded_by_web",
        "When an admin saves a change before the watcher applied the PC's, the PC's "
        "revision becomes `superseded`. `config edit` says which revision replaced it and "
        "exits 6, and the watcher applies the admin's change.",
    ),
    excluded(
        MACHINE,
        "config.pc_edit->still_pending",
        "When the running watcher hasn't applied the change after two minutes, `config "
        "edit` says the revision is still waiting and exits 5.",
        "It takes the full two-minute wait; test_cli_config.py covers it with the wait set to "
        "zero.",
    ),
    # --- a watcher with no settings ----------------------------------------------------------
    covered(
        MACHINE,
        "config.no_settings->waiting",
        "A watcher with no settings on the PC or in Data Hub (Data Hub refused the ones "
        "`init` sent) starts in `waiting` with the reason `no_settings`, and keeps sending "
        "heartbeats.",
    ),
    covered(
        MACHINE,
        "config.no_settings->watching_after_revision",
        "The first revision, sent with `config edit` on the PC, takes the waiting watcher to "
        "`watching` without a restart.",
    ),
    # --- a watcher that could not load its settings ----------------------------------------------
    excluded(
        MACHINE,
        "config.settings_unavailable->waiting",
        "A watcher that could not load its settings, because a request to Data Hub or a read "
        "of the record or of config.yaml failed, waits with the reason `settings_unavailable`.",
        "It needs a failure in the middle of a start; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "config.settings_unavailable->watching_after_retry",
        "It works the settings out again at each heartbeat, and starts once it has them.",
        "It needs a failure in the middle of a start; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "config.settings_unavailable->no_settings",
        "When a later try finds that there are no settings anywhere, the reason changes to "
        "`no_settings` and the tries end.",
        "It needs a failure in the middle of a start; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "config.no_settings->settings_unavailable",
        "When the first revision a waiting watcher adopts can't be stored, it goes on waiting "
        "with the reason `settings_unavailable`, and tries again at the next heartbeat.",
        "It needs a state database that fails; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    # --- switching environments ----------------------------------------------------------------
    excluded(
        MACHINE,
        "config.env_switch->uses_target_settings",
        "After `config set-environment`, a target registration that has config revisions "
        "keeps its own settings, and the watcher uses them at its next start.",
        "Environment switching is left to unit tests, like "
        "`environment.switch->active_environment_changed`: TestSwitchSettings in "
        "test_cli_set_environment.py.",
    ),
    excluded(
        MACHINE,
        "config.env_switch->seeds_target_without_revisions",
        "A target registration with no config revisions gets the current environment's "
        "settings as its revision 1. When they can't be sent, they stay on the PC for the "
        "target, and its first start sends them.",
        "Environment switching is left to unit tests, like "
        "`environment.switch->active_environment_changed`: TestSwitchSettings in "
        "test_cli_set_environment.py.",
    ),
    excluded(
        MACHINE,
        "config.env_switch->moves_old_file_settings",
        "A switch before 1.5.0 first starts, with the settings still in config.yaml, copies "
        "them to the target and keeps them on the PC for the environment it leaves, whose "
        "next start there sends them.",
        "Environment switching is left to unit tests, like "
        "`environment.switch->active_environment_changed`: TestSwitchSettings in "
        "test_cli_set_environment.py.",
    ),
)

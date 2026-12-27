"""Moving the settings out of an old ``config.yaml``, once, at the first start of watcher 1.5.0.

A watcher before 1.5.0 kept its settings in the ``instrument:`` block of ``config.yaml``.
Watcher 1.5.0 keeps them in Data Hub, and a record of the applied ones in its state database.
At each start it reads two facts, whether the file still has the settings and what its record
says, and picks one row of table D in ``docs/developer/watcher.md``.

Code: ``runtime.py`` (``startup_row``, ``WatcherSupervisor._settle_settings_at_start``,
``_migrate``, ``_record_on_server``), ``config_io.py`` (``legacy_settings``), ``state.py``
(``AppliedConfig``); server side the legacy ``PUT /watchers/{id}/config`` handling and
``config-revisions/from-pc``.
"""

from __future__ import annotations

from e2e_support.catalog.model import Transition, covered, excluded

MACHINE = "settings_migration"

TRANSITIONS: tuple[Transition, ...] = (
    covered(
        MACHINE,
        "migration.legacy_file->stripped",
        "The first start with an old config.yaml pushes the file once (trigger `migration`), "
        "records the settings with the revision that matches them, and saves config.yaml "
        "without the settings. The watcher watches with them, and later starts push nothing.",
    ),
    covered(
        MACHINE,
        "migration.offline_pc_edit->settled_by_push",
        "An edit made to the old file while the watcher was stopped is settled by that push, "
        "as before 1.5.0: it becomes a new applied `pc` revision, based on the revision the "
        "old watcher had applied, and the watcher records it.",
    ),
    covered(
        MACHINE,
        "migration.pending_web_change->applied",
        "A change saved in Data Hub while the old watcher was stopped wins over an older "
        "edit of the file: the push keeps the edit as a `superseded` revision, and the "
        "watcher applies and records the web change before it starts watching.",
    ),
    excluded(
        MACHINE,
        "migration.pending_change->never_sent_over",
        "When only the request for the pending revision fails, the watcher finds that revision "
        "in the list and applies it. It sends nothing while one is pending.",
        "It needs one request of a start to fail and the next to work; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    covered(
        MACHINE,
        "migration.no_server_revision->revision_1_created",
        "When the push fails and Data Hub has no revisions, the watcher sends the file's "
        "settings through `from-pc` as revision 1, applies it and records it. The failed "
        "push is reported as `config_sync_failed`.",
    ),
    covered(
        MACHINE,
        "migration.server_refused->runs_on_local_settings",
        "When Data Hub refuses the file's settings, the watcher still watches with them, "
        "records them with the reason, strips the file, and reports `settings_not_recorded`.",
    ),
    covered(
        MACHINE,
        "migration.revision_not_recorded->retried_next_start",
        "When Data Hub can't be reached, the watcher watches with the file's settings, "
        "records them without a revision, and strips the file. The next start sends them "
        "and records the revision.",
    ),
    excluded(
        MACHINE,
        "migration.out_of_date_copy->dropped",
        "A copy of unsent settings that is older than Data Hub's newest applied revision is "
        "not sent: the watcher switches to that revision.",
        "Needs a second state database with an old copy; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    covered(
        MACHINE,
        "migration.crash_after_store->strip_only",
        "A file that still has the settings next to a record of them (the watcher stopped "
        "after it stored the record and before it saved the file) is only stripped: "
        "nothing is pushed or sent again.",
    ),
    excluded(
        MACHINE,
        "migration.file_switched_meanwhile->left_alone",
        "A config.yaml whose environment or active watcher changed while the watcher started "
        "is not written, so the switch is kept.",
        "It needs a switch in the middle of a start; TestSettingsAtStart in "
        "test_config_revisions.py covers it.",
    ),
    excluded(
        MACHINE,
        "migration.after_rollback->moved_again",
        "After a rollback to a watcher from 1.4.0 that ran on settings put back in "
        "config.yaml, and an update to 1.5.0 again, the file is newer than the record: the "
        "start drops the record and moves the file's settings again.",
        "Needs a release before 1.5.0 installed on the PC; covered by TestSettingsAtStart in "
        "test_config_revisions.py, which writes the keys that watcher leaves.",
    ),
)

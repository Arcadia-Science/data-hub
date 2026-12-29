"""Deleting uploaded files from the instrument PC once a run has been quiet (watcher 1.6.0).

Code: ``local_deletion.py`` (``LocalDeletionWorker``, ``LocalDeleter``), ``paths.py``,
``state.py`` (the ``local_deletions`` table), and the forget path in ``monitor.py`` and
``run_detector.py``; server side ``app/api/v1/watchers/[watcherId]/local-deletions`` and
``lib/api/local-deletion``.

Three things have transitions here. ``retention.*`` is what the watcher does with the setting it
is told. ``localfile.*`` is the work on one listed file::

    listed -> hashed -> confirmed -> intent -> deleted -> outcome -> acknowledged

``localpath.*`` is what the watcher remembers of a path once its file is gone. What the server
does with a new file at such a path is in ``detection`` (``file.freed_path->...``), and what only
Windows has (a file another program holds open, a junction, a network share that drops) is in
``windows_service``.
"""

from __future__ import annotations

from e2e_support.catalog.model import CLI, Transition, covered, excluded

MACHINE = "local_deletion"

TRANSITIONS: tuple[Transition, ...] = (
    # --- the setting --------------------------------------------------------------------------
    covered(
        MACHINE,
        "retention.off->nothing_checked",
        "With retention off, the watcher goes on asking for the list, gets the mode `off` and no "
        "files, and looks at none. Each request states the folder its heartbeats report.",
    ),
    covered(
        MACHINE,
        "retention.dry_run->only_counted",
        "In a dry run every check runs and the server counts what would have been deleted and "
        "kept. No file, no file record and nothing the watcher remembers changes, and a file is "
        "counted once per version of the setting.",
    ),
    covered(
        MACHINE,
        "retention.delete->files_deleted",
        "With the mode `delete`, the uploaded files of a run that has been quiet for the set "
        "number of days leave the PC. Their records and their S3 objects stay.",
    ),
    covered(
        MACHINE,
        "retention.batch_done->next_list_at_once",
        "A list holds at most 20 files. After a batch that got somewhere the watcher asks for "
        "the next one at once, not at the next poll.",
    ),
    covered(
        MACHINE,
        "retention.changed->batch_ended",
        "Retention switched off while a batch is under way stops the next delete: the server "
        "refuses the go with `policy_changed`, and the watcher drops the rest of its list. A "
        "delete that had happened is still recorded.",
    ),
    covered(
        MACHINE,
        "retention.outside_production->dry_run",
        "A watcher that isn't connected to production does a dry run even when the mode is "
        "`delete`, and says so in its requests (`dry_run_reason: environment`).",
    ),
    covered(
        MACHINE,
        "retention.opted_in->files_deleted",
        "With `DATA_HUB_WATCHER_ALLOW_LOCAL_DELETION=1` in its env file, a watcher outside "
        "production deletes too. Any other value is no opt-in. The files it had checked in a "
        "dry run are listed again only once the setting changes.",
    ),
    covered(
        MACHINE,
        "retention.no_routes->asked_again_later",
        "A server without the deletion routes (an HTML 404) is asked once and then left alone "
        "for 10 polls. Everything else goes on. Once the routes answer, the watcher deletes "
        "without a restart.",
    ),
    covered(
        MACHINE,
        "retention.busy->waits_until_idle",
        "While a file is waiting for stability, no listed file is hashed or deleted. The batch "
        "goes on once the instrument is done writing.",
    ),
    covered(
        MACHINE,
        "retention.folder_leads_elsewhere->not_asked",
        "A watch folder that resolves to another place than when the settings were loaded (here "
        "one behind a link that was made later; on Windows also a mapped drive that was "
        "connected later) stops the watcher from asking for a list, in any mode, with one "
        "warning in its log. So the server doesn't record that folder on the instrument's older "
        "files. After a restart the watcher states the folder it resolves to, and they leave.",
        platforms=CLI,
    ),
    # --- files that are not listed --------------------------------------------------------------
    covered(
        MACHINE,
        "localfile.run_active->not_listed",
        "A file of a run that was active within the set number of days stays, and the watcher is "
        "never asked about it.",
    ),
    covered(
        MACHINE,
        "localfile.not_uploaded->not_listed",
        "A file that isn't in S3 stays, next to files of its run that leave.",
    ),
    covered(
        MACHINE,
        "localfile.other_folder->not_listed",
        "After the watch folder was changed, files uploaded from the earlier folder stay there "
        "and are not called missing.",
    ),
    covered(
        MACHINE,
        "localfile.run_deleted->still_deleted",
        "Files of a run that was deleted in Data Hub leave the PC as well. Their S3 copy stays, "
        "so restoring the run brings them back.",
    ),
    # --- one listed file ------------------------------------------------------------------------
    covered(
        MACHINE,
        "localfile.hashed->deleted",
        "The size and the checksum of the file on the PC are those of the S3 object, the server "
        "says go, and the watcher deletes that one file. The server records it as `deleted`.",
    ),
    covered(
        MACHINE,
        "localfile.deleted->empty_folders_removed",
        "The folders that a delete left empty are removed, up to the watch folder. One that "
        "holds anything else stays with what is in it.",
    ),
    covered(
        MACHINE,
        "localfile.hashed->would_delete",
        "In a dry run a file that passes every check stays, and is counted as one that would "
        "have been deleted.",
    ),
    covered(
        MACHINE,
        "localfile.hashed->kept_changed",
        "A file whose bytes differ from the S3 object, with another size or the same one, is "
        "kept as `changed` and not asked about again under the same setting. The files after it "
        "still go.",
    ),
    covered(
        MACHINE,
        "localfile.hashed->kept_s3_unverified",
        "A file whose object S3 can't confirm is kept as `s3_unverified`, with an error event.",
    ),
    covered(
        MACHINE,
        "localfile.hashed->no_answer_kept",
        "Without an answer to the request for a go (the server fails, or its go gets lost on the "
        "way) the file stays and the batch ends. A later poll asks again.",
    ),
    covered(
        MACHINE,
        "localfile.confirmed->kept_changed_since",
        "A file that is rewritten after it was hashed, with the same size, is kept although the "
        "server said go. The next try records it as `changed`.",
    ),
    excluded(
        MACHINE,
        "localfile.hashed->waiting_upload_dropped",
        "A go is refused while another record for the same path still waits to upload, and the "
        "watcher leaves the file alone.",
        "The list leaves such a file out, so the watcher sees this answer only when the second "
        "record appears between the list and the request for a go. "
        "watcher/tests/integration/test_local_deletion.py makes that happen against the real "
        "server.",
    ),
    excluded(
        MACHINE,
        "localfile.hashed->folder_mismatch_dropped",
        "A go is refused for a file that was uploaded from another folder, and the watcher "
        "leaves the file alone.",
        "The list leaves such a file out (`localfile.other_folder->not_listed`), and a change of "
        "the folder replaces the worker. watcher/tests/integration/test_local_deletion.py asks "
        "the real server.",
    ),
    excluded(
        MACHINE,
        "localfile.hashing->cancelled",
        "A hash in progress ends when an upload starts, a new file appears or the watcher is told "
        "to stop, and the file is looked at again at a later poll.",
        "The suite's files are hashed in well under a millisecond, so nothing can arrive during a "
        "hash. TestOneFileStops and TestWorkerIdle in watcher/tests/test_local_deletion.py cover "
        "it.",
    ),
    covered(
        MACHINE,
        "localfile.listed->not_found",
        "A listed file that isn't in the folder is recorded as `not_found`, without a request for "
        "a go.",
    ),
    covered(
        MACHINE,
        "localfile.listed->kept_read_only",
        "A file marked read-only is kept as `read_only`, and the next file still gets its turn.",
    ),
    covered(
        MACHINE,
        "localfile.listed->kept_locked",
        "A file that can't be opened (here one with no permissions; a file that a Windows program "
        "holds open is `localfile.listed->kept_sharing_violation`) is kept as `locked`, and the "
        "next file still gets its turn.",
        platforms=CLI,
    ),
    covered(
        MACHINE,
        "localfile.kept->retried_after_a_day",
        "A file kept as `locked` or `s3_unverified` is listed again after a day, and leaves once "
        "it can be read, or once S3 can confirm it.",
    ),
    covered(
        MACHINE,
        "localfile.listed->kept_unsafe_path",
        "A file whose path goes through a symlink is kept as `unsafe_path`. The file behind the "
        "link and the link itself stay.",
        platforms=CLI,
    ),
    covered(
        MACHINE,
        "localfile.folder_gone->nothing_reported",
        "While the watch folder is gone, no listed file is reported as missing. The files leave "
        "once the folder is back.",
        platforms=CLI,
    ),
    # --- the watcher's notes, and what a crash leaves ---------------------------------------------
    covered(
        MACHINE,
        "localfile.intent->not_saved_kept",
        "A watcher that can't write its note right before the delete (its disk is full, say) "
        "doesn't delete, although the server said go.",
    ),
    covered(
        MACHINE,
        "localfile.intent->recovered_as_deleted",
        "After a kill between the delete and the note of its outcome, the next start sees that "
        "the file is gone and reports it as deleted.",
    ),
    covered(
        MACHINE,
        "localfile.intent->discarded_file_there",
        "After a kill between the note and the delete, the next start drops the note. The file "
        "leaves only after a new go.",
    ),
    covered(
        MACHINE,
        "localfile.outcome->reported_after_restart",
        "An outcome that the server couldn't take is sent again at each poll and after a restart, "
        "and is recorded once.",
    ),
    covered(
        MACHINE,
        "localfile.outcome->repeat_not_counted_twice",
        "An outcome that the server recorded, but whose answer got lost, is sent again. The "
        "server acknowledges it without counting it again.",
    ),
    covered(
        MACHINE,
        "localfile.outcome->refused_and_listed_again",
        "A report that the server refuses with a 400 is dropped, and no path is forgotten. The "
        "server lists the file again, the watcher finds nothing there, and the server records it "
        "as deleted because it had given a go within the last day.",
    ),
    # --- the watcher's memory of a path ---------------------------------------------------------
    covered(
        MACHINE,
        "localpath.acknowledged->forgotten",
        "Once the server has acknowledged that a file is gone (`deleted` or `not_found`), the "
        "watcher forgets its path everywhere. In a dry run it forgets nothing.",
    ),
    covered(
        MACHINE,
        "localpath.acknowledged->forgotten_after_restart",
        "A path that a kill kept from being forgotten is forgotten at the next start, before the "
        "start-up scan.",
    ),
    covered(
        MACHINE,
        "localpath.forgotten->new_file_reported",
        "A different file written at a forgotten path is reported and uploaded like any new file.",
    ),
    covered(
        MACHINE,
        "localpath.new_file_before_forget->reported_after_it",
        "A file that lands at the path before it is forgotten is not taken for the listed one: it "
        "is neither deleted nor lost, and is reported and uploaded once the path is forgotten.",
    ),
    covered(
        MACHINE,
        "localpath.forgotten->same_file_maps_back",
        "The same file put back at a forgotten path is reported, and nothing is uploaded, because "
        "the server has it. It is deleted again only once the run has been quiet again.",
    ),
    covered(
        MACHINE,
        "localpath.forgotten->restart_remembers_nothing",
        "A restart after files were deleted sends nothing about them and reports none as missing.",
    ),
)

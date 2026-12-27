"""The Windows service: install, the SCM's recovery actions, the upgrade worker, uninstall.

These transitions exist only on Windows and are covered only by ``test_windows_service.py``.
The shared scenario files run under the service as well, through the driver.

Code: ``service.py`` (``install_service``, ``_run_service_loop``, the bootstrap log),
``scheduled_task.py``, ``upgrade_worker.py``, ``logging_setup.py``, and the ``service``
group in ``cli.py``. The suite starts the service for real, so it needs an elevated shell.
"""

from __future__ import annotations

from e2e_support.catalog.model import SERVICE, Transition, covered, excluded

MACHINE = "windows_service"

TRANSITIONS: tuple[Transition, ...] = (
    # --- install ----------------------------------------------------------------------------
    covered(
        MACHINE,
        "service.not_installed->installed",
        "`service install` registers the DataHubWatcher service with automatic start, as "
        "LocalSystem, and writes the upgrade worker script and its scheduled task. (It "
        "creates the ProgramData log folder when that is missing; the test doesn't claim "
        "that, because the folder is there already on a machine that has run the service.)",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.install->registry_paths",
        "`ConfigPath` and `EnvPath` under the service's registry key hold the config file "
        "and env file the service will load.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.install->recovery_actions",
        "`sc qfailure` shows restart after 60 s and restart after 120 s, with the "
        "actions-on-non-crash-failures flag set, and the failure actions in the registry "
        "end with a third entry that does nothing (`sc qfailure` prints no line for it).",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.install->delayed_start_and_dependencies",
        "The service is set to delayed automatic start and depends on Tcpip and Dnscache.",
        platforms=SERVICE,
    ),
    # --- running ----------------------------------------------------------------------------
    covered(
        MACHINE,
        "service.installed->running",
        "`service start` takes the service to `running`: the server sees `watching` and a "
        "`watcher_started` event that says the service started.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.running->stopped",
        "`service stop` ends the service gracefully with a `stopped` heartbeat and a "
        "`watcher_stopped` event, and the SCM does not restart it.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.stop->clean_stop_during_start",
        "A `service stop` that arrives while the service is still starting (its first "
        "heartbeat is held up) is not lost: a thread hands it to the supervisor's "
        "`request_stop` at once, which ends the start-up scan, and when the first heartbeat "
        "has returned the service stops cleanly, with a `stopped` heartbeat and a "
        "`watcher_stopped` event. (The CLI has the same window, which is "
        "`process.stop->clean_stop_during_scan`.)",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.stopped->running_again",
        "A stopped service starts again and resumes without reporting its files twice.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.running->recovery_restart",
        "Killing the service process makes the SCM restart it after 60 seconds.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.running->logs_written",
        "The service writes watcher.log in ProgramData and to the Windows Event Log.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.running->state_in_config_dir",
        "The state database and the upgrade sentinels live in the directory of the "
        "registered config file, not in the LocalSystem profile. The state database is "
        "asserted here, and the sentinels (the in-progress marker, the request and the "
        "result) in `service.upgrade->worker_mandatory_installs`.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.env_file->overrides_applied",
        "Test overrides written to the registered env file take effect once the service has "
        "restarted.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.env_file->log_level_honored",
        "`DATA_HUB_WATCHER_LOG_LEVEL` in the registered env file sets the service's log "
        "level, as it does for `watch`.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.config_revision->applied_without_restart",
        "A config revision from the web app is applied inside the running service without "
        "the process exiting.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.missing_folder->waits_without_restart_loop",
        "A missing watch folder makes the service wait with `waiting` heartbeats instead of "
        "exiting, so the SCM does not restart it in a loop.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "file.locked->pending_until_released",
        "A file held open with exclusive sharing by a writer stays pending, and is "
        "reported and uploaded once the writer closes it.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "file.locked->uploaded_after_release",
        "A file that an instrument keeps open with exclusive sharing after its last write "
        "is uploaded once the instrument releases it, without a restart of the watcher. "
        "The file counts as stable after the stability period (stability reads only the "
        "size and the modification time, which stopped changing), so the run is reported. "
        "Reading it for the upload hits a sharing violation, which is not a failed "
        "attempt: the watcher queues one `upload_failed` event that says it will retry, "
        "and the upload worker tries the file again on each poll until it can be read. "
        "The test uses `ExclusiveWriter`, which writes once and holds the file past the "
        "stability period.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.system_shutdown->clean_stop",
        "The service tells the SCM it takes the preshutdown notification that Windows sends "
        "before a restart or a full shutdown (`SERVICE_ACCEPT_PRESHUTDOWN`; `sc queryex` "
        "lists ACCEPTS_PRESHUTDOWN), and its handler stops the service as `service stop` "
        "does, with a `stopped` heartbeat and a `watcher_stopped` event that say Windows is "
        "shutting down. The test reads only the controls `sc queryex` lists, because a "
        "test can't send a preshutdown to a service. The unit tests cover the handler and "
        "the limits the stop sets itself (about 8 s in all). So the test doesn't show that "
        "a stop finishes in the time Windows waits, 10 s by default from Windows 10 "
        "version 1703: only a real restart does. With Fast Startup on, a shutdown from the "
        "Start menu doesn't stop the service.",
        platforms=SERVICE,
    ),
    # --- start-up failures and the SCM's recovery -------------------------------------------
    covered(
        MACHINE,
        "service.registry_unreadable->failure_exit",
        "A service whose registry values cannot be read logs why and stops with a failure "
        "exit code (a non-zero one, which the SCM's recovery treats as a failure). The "
        "recovery is off in this test: a start-up refusal ends in the same `SystemExit(1)` "
        "whatever its cause, and `service.api_unreachable->recovery_restart` waits for the "
        "restart of that exit once.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.no_api_url->failure_exit",
        "A config with no API URL for its environment is logged, and the service stops with "
        "a failure exit code. As for `service.registry_unreadable->failure_exit`, the "
        "recovery is off here.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.api_unreachable->recovery_restart",
        "An unreachable API at start makes the service stop with a failure exit code (the "
        "win32 code 1066 with the service-specific code 0x20000001, which is what pywin32 "
        "reports for a `SystemExit(1)`), the SCM restarts it after 60 s, and it runs once "
        "the API is back. It is the one start-up refusal whose restart is waited for.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.instrument_pending->failure_exit",
        "A pending instrument is logged, and the service stops with a failure exit code. "
        "The recovery is off here, as for `service.registry_unreadable->failure_exit`.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.no_watcher_id->failure_exit",
        "A config with no watcher id is logged, and the service stops with a failure exit "
        "code. The recovery is off here, as for `service.registry_unreadable->failure_exit`.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.failures->stays_stopped_after_two",
        "A crash (a kill) is the first failure and two refused starts after it are the "
        "second and third, so a crash and a `SystemExit(1)` count as failures of one "
        "service: the restarts come after 60 s and 120 s, and after the third failure the "
        "service stays stopped, because the failure actions end with an entry that does "
        "nothing (read from the registry: waiting for a restart that doesn't come would "
        "take longer than the 120 s of the second one).",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.config_invalid->logged_in_watcher_log",
        "A config that doesn't load (missing, not UTF-8, malformed or invalid) is logged in "
        "`watcher.log`, and the service ends through the `SystemExit(1)` path, like the other "
        "start-up refusals. The shared `startup.config_invalid->refused` is covered under the "
        "service as well, because it reads that text.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.broken_install->bootstrap_log",
        "A service whose interpreter cannot start the service module writes the traceback "
        "to service-bootstrap.log in ProgramData.",
        platforms=SERVICE,
    ),
    # --- the upgrade worker -----------------------------------------------------------------
    covered(
        MACHINE,
        "service.upgrade_task->repaired_after_deletion",
        "If the scheduled task is deleted but the worker script remains, the next service "
        "start registers the task again.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.upgrade_task->repair_impossible_warned",
        "If both the task and the worker script are missing, the service logs that "
        "`service reinstall` is needed and keeps running.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.upgrade->worker_mandatory_installs",
        "A mandatory release is dispatched to the worker (`update_started` with "
        "`via_worker`), which stops the service, runs uv and starts the service again, and "
        "the new version queues `update_succeeded`.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.upgrade->worker_idle_gated",
        "A non-mandatory release is dispatched to the worker only once the idle window has passed.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.upgrade->worker_failure_reported",
        "When uv fails inside the worker, the service that comes back on the old version "
        "queues `update_failed` with the worker's error text.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.upgrade->worker_dispatch_once",
        "One upgrade is dispatched to the worker once: the server sees one `update_started` for "
        "it. After `_apply_via_worker` has triggered the task, the watcher remembers "
        "the hand-off for 10 minutes and its update checks dispatch nothing, so with a check on "
        "every heartbeat no tick dispatches the upgrade again before the worker has stopped the "
        "service. The test checks on every heartbeat (1 s) and holds an upload in flight across "
        "the worker's `Stop-Service`: the stop waits for it until about 15 s in and then cuts it "
        "off, and the heartbeat keeps ticking until then. The test first checks that a "
        "heartbeat tick ran between the dispatch and the old service's final heartbeat, so a "
        "check did run in that window. The scenarios of the upgrade itself compare the events "
        "with a repeat counted once.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.deregistered->stays_stopped",
        "After three heartbeats in a row get the server's deregistered reply, the running service "
        "stops itself and exits 0, a clean stop for the SCM, so its recovery actions do not "
        "restart it and it stays stopped. (A failure exit would make the SCM restart a watcher "
        "that can never recover.) It is the service side of "
        "`watcher.deregistered->process_exits`, which exits non-zero under `watch`.",
        platforms=SERVICE,
    ),
    # --- reinstall and uninstall ------------------------------------------------------------
    covered(
        MACHINE,
        "service.reinstall->service_replaced",
        "`service reinstall` stops, removes, installs and starts the service in one command.",
        platforms=SERVICE,
    ),
    covered(
        MACHINE,
        "service.uninstall->cleaned_up",
        "`service uninstall` removes the service, its registry values and its scheduled "
        "task, and leaves the logs.",
        platforms=SERVICE,
    ),
    # --- left out: deleting local files (watcher 1.6.0) ---------------------------------------
    # The scenarios in test_local_deletion.py run under the service too. These are the ones that
    # need something only Windows has, and nobody has tried them on a real Windows PC.
    excluded(
        MACHINE,
        "localfile.listed->kept_sharing_violation",
        "A file that another program holds open is kept as `locked`, whether it can't be opened "
        "for reading or only the delete is refused.",
        "It needs a program that shares its file for reading and not for deleting. "
        "TestTheDeleteFails in test_local_deletion.py raises the Windows errors.",
        platforms=SERVICE,
    ),
    excluded(
        MACHINE,
        "localfile.listed->kept_junction",
        "A file whose path goes through a junction is kept as `unsafe_path`, and the junction "
        "stays, though `os.rmdir` would remove one.",
        "It needs a real NTFS junction. test_local_deletion.py and test_paths.py stand one in.",
        platforms=SERVICE,
    ),
    excluded(
        MACHINE,
        "localfile.share_dropped->nothing_reported",
        "While the network share or mapped drive that holds the watch folder doesn't answer, no "
        "listed file is reported as missing.",
        "It needs a network share that can be cut off. test_folder_probe.py covers the look at "
        "the folder, and TestOneFileCantBeUsed in test_local_deletion.py what the worker does "
        "with it.",
        platforms=SERVICE,
    ),
    # --- left out ---------------------------------------------------------------------------
    excluded(
        MACHINE,
        "service.failure_count->reset_after_24h",
        "The SCM forgets earlier failures after 24 hours of healthy running.",
        "Waiting a day is not possible. The reset period is asserted in "
        "`service.install->recovery_actions`, not exercised.",
        platforms=SERVICE,
    ),
    excluded(
        MACHINE,
        "service.boot->delayed_start_runs",
        "The delayed automatic start runs the service after the network is up at boot.",
        "It needs a reboot. The delayed-start flag and the dependencies are asserted in "
        "`service.install->delayed_start_and_dependencies`.",
        platforms=SERVICE,
    ),
    excluded(
        MACHINE,
        "service.env_switch->envpath_rewritten",
        "An environment switch rewrites the service's registered EnvPath.",
        "Environment switching is left to unit tests (test_cli_set_environment.py and "
        "test_service.py).",
        platforms=SERVICE,
    ),
)

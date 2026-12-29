"""What runs on a test PC: the program, and the commands that talk to it."""

from __future__ import annotations
import base64
import json
import logging
import os
import signal
import socket
import sys
from pathlib import Path

from test_watchers.mailbox import ask, follow, look

# In memory, so it is empty after the PC was switched off. `windows` has the one for Windows.
RUN_FOLDER = Path("/run/test-watcher")
TOKEN_FILE = Path("/run/secrets/watcher_token")
INSTRUMENT_VARIABLE = "TEST_WATCHER_INSTRUMENT"
APP_URL_VARIABLE = "TEST_WATCHER_APP_URL"
# The watcher's environment. `preview`, the default, keeps it from updating itself.
ENVIRONMENT_VARIABLE = "TEST_WATCHER_ENVIRONMENT"

# Only one program can listen here, so a second one on the same PC ends at once.
_LOCK_PORT = 47115


def _run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [test-watcher] %(message)s")
    with socket.create_server(("127.0.0.1", _LOCK_PORT)):
        if sys.platform == "win32":
            from test_watchers import windows

            windows.run_program()
        else:
            _run_in_container()


def _run_in_container() -> None:
    # Here, so that the other commands start fast.
    from data_hub_watcher.constants import DEFAULT_CONFIG_DIR
    from test_watchers.api import Api
    from test_watchers.pcs import PCS
    from test_watchers.process import LinuxWatcher, kill_leftovers, watcher_variables
    from test_watchers.program import Program

    # `docker stop` sends this. The program then stops the watcher and ends.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    token = TOKEN_FILE.read_text(encoding="utf-8").strip()
    app_url = os.environ[APP_URL_VARIABLE]
    environment = "staging" if os.environ.get(ENVIRONMENT_VARIABLE) == "staging" else "preview"
    pc = PCS[os.environ[INSTRUMENT_VARIABLE]]
    kill_leftovers()
    watcher = LinuxWatcher(
        watcher_variables(environment, token, may_delete_files=pc.may_delete_files)
    )
    try:
        Program(
            pc,
            api=Api(app_url, token),
            app_url=app_url,
            environment=environment,
            process=watcher,
            config_folder=DEFAULT_CONFIG_DIR,
            watch_folder=Path.home() / "Data",
            run_folder=RUN_FOLDER,
        ).run()
    finally:
        watcher.stop()


def _run_folder() -> Path:
    if sys.platform != "win32":
        return RUN_FOLDER
    from test_watchers import windows

    return windows.run_folder()


def encoded(*command: str) -> list[str]:
    """*command* as letters and digits only, so that no shell on the way to a machine on AWS can
    read anything else into it. `main` takes it in this form too."""
    return ["encoded", base64.urlsafe_b64encode(json.dumps(command).encode()).decode()]


def main(arguments: list[str]) -> None:
    match arguments:
        case ["encoded", text]:
            main(json.loads(base64.urlsafe_b64decode(text)))
        case ["run"]:
            _run()
        case ["ask", request]:
            print(ask(_run_folder(), json.loads(request)))
        case ["look"]:
            print(json.dumps(look(_run_folder())))
        case ["look-without-answers"]:
            # What Systems Manager returns of all PCs together is limited to 24,000 characters.
            print(json.dumps({**look(_run_folder()), "answers": {}}))
        case ["follow", name]:
            print(json.dumps(follow(_run_folder(), name)))
        case _:
            sys.exit(
                "Usage: python -m test_watchers.pc "
                "run | ask <request> | look | look-without-answers | follow <name>"
            )


if __name__ == "__main__":
    main(sys.argv[1:])

"""What runs on a pretend PC: the program, and the two commands that talk to it."""

from __future__ import annotations
import json
import logging
import os
import signal
import socket
import sys
from pathlib import Path

from test_watchers.mailbox import ask, look

# Emptied when the PC is switched off.
RUN_FOLDER = Path("/run/test-watcher")
TOKEN_FILE = Path("/run/secrets/watcher_token")
INSTRUMENT_VARIABLE = "TEST_WATCHER_INSTRUMENT"
APP_URL_VARIABLE = "TEST_WATCHER_APP_URL"

# Only one program can listen here, so a second one on the same PC ends at once.
_LOCK_PORT = 47115


def _run() -> None:
    # Here, so that `ask` and `look` start fast.
    from data_hub_watcher import testing_overrides
    from data_hub_watcher.constants import DEFAULT_CONFIG_DIR
    from test_watchers.api import Api
    from test_watchers.pcs import PCS
    from test_watchers.process import LinuxWatcher, kill_leftovers
    from test_watchers.program import Program

    logging.basicConfig(level=logging.INFO, format="%(asctime)s [test-watcher] %(message)s")
    # `docker stop` sends this. The program then stops the watcher and ends.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    token = TOKEN_FILE.read_text(encoding="utf-8").strip()
    app_url = os.environ[APP_URL_VARIABLE]
    with socket.create_server(("127.0.0.1", _LOCK_PORT)):
        kill_leftovers()
        Program(
            PCS[os.environ[INSTRUMENT_VARIABLE]],
            api=Api(app_url, token),
            app_url=app_url,
            process=LinuxWatcher(
                {
                    "DATA_HUB_API_KEY": token,
                    testing_overrides.HEARTBEAT_INTERVAL_ENV_VAR: "5",
                    testing_overrides.UPLOAD_POLL_INTERVAL_ENV_VAR: "5",
                }
            ),
            config_folder=DEFAULT_CONFIG_DIR,
            watch_folder=Path.home() / "Data",
            run_folder=RUN_FOLDER,
        ).run()


def main() -> None:
    match sys.argv[1:]:
        case ["run"]:
            _run()
        case ["ask", request]:
            print(ask(RUN_FOLDER, json.loads(request)))
        case ["look"]:
            print(json.dumps(look(RUN_FOLDER)))
        case _:
            sys.exit("Usage: python -m test_watchers.pc run | ask <request> | look")


if __name__ == "__main__":
    main()

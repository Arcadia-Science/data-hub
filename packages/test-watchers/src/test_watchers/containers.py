"""The pretend PCs as Docker containers, one for each instrument.

`up`, `down` and `talk` are for this computer. The Linux machine on AWS runs the same containers,
and `staging` builds its commands from the rest.
"""

from __future__ import annotations
import json
import os
import subprocess
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from test_watchers.pc import (
    APP_URL_VARIABLE,
    ENVIRONMENT_VARIABLE,
    INSTRUMENT_VARIABLE,
    RUN_FOLDER,
    TOKEN_FILE,
)
from test_watchers.pcs import Pc

IMAGE = "data-hub-test-watcher"
_PROJECT = "data-hub-test-watchers"
# With `-p`, because COMPOSE_PROJECT_NAME wins over the name in the file.
_COMPOSE = ("docker", "compose", "-p", _PROJECT)
TOKEN_VARIABLE = "TEST_WATCHERS_TOKEN"
# Compose reads the file of the folder this runs in, if there is one. The test watchers aren't in
# it, which makes them orphans.
DOWN = (*_COMPOSE, "down", "--remove-orphans")


class PcOff(Exception):
    """The PC isn't running. *start_with* is the command that starts it."""

    def __init__(self, why: str, start_with: str = "up") -> None:
        super().__init__(why)
        self.start_with = start_with


def _name(instrument_id: str) -> str:
    return f"test-watcher-{instrument_id}"


def compose_file(
    pcs: Iterable[Pc], app_url: str, *, image: str = IMAGE, environment: str | None = None
) -> dict[str, Any]:
    """What `docker compose` runs. It names the variable that holds the token, not the token."""
    variables = {APP_URL_VARIABLE: app_url}
    if environment is not None:
        variables[ENVIRONMENT_VARIABLE] = environment
    return {
        "name": _PROJECT,
        "services": {
            pc.instrument_id: {
                "image": image,
                "container_name": _name(pc.instrument_id),
                "hostname": pc.hostname,
                "environment": {INSTRUMENT_VARIABLE: pc.instrument_id, **variables},
                "secrets": [TOKEN_FILE.name],
                # In memory, so it is empty again after a restart of the container.
                "tmpfs": [f"{RUN_FOLDER}:mode=1777"],
                # Docker Desktop has this name already. Docker on Linux doesn't.
                "extra_hosts": ["host.docker.internal:host-gateway"],
                "init": True,
                "restart": "unless-stopped",
                # The watcher may take a while to stop.
                "stop_grace_period": "60s",
                "logging": {"driver": "json-file", "options": {"max-size": "5m", "max-file": "2"}},
            }
            for pc in pcs
        },
        "secrets": {TOKEN_FILE.name: {"environment": TOKEN_VARIABLE}},
    }


def up(repo: Path, pcs: Iterable[Pc], app_url: str, token: str) -> None:
    """Build the image from this checkout, and switch on a fresh container for each PC."""
    dockerfile = repo / "packages/test-watchers/Dockerfile"
    subprocess.run(["docker", "build", "-t", IMAGE, "-f", dockerfile, repo], check=True)
    subprocess.run(
        [*_COMPOSE, "-f", "-", "up", "-d", "--force-recreate", "--remove-orphans"],
        input=json.dumps(compose_file(pcs, app_url)),
        env={**os.environ, TOKEN_VARIABLE: token},
        text=True,
        check=True,
    )


def down() -> None:
    """Stop the watchers, and remove the containers and everything in them."""
    subprocess.run([*DOWN], check=True)


def talk_command(instrument_id: str, *command: str) -> list[str]:
    """How to run one of the commands of `test_watchers.pc` on a PC."""
    return ["docker", "exec", _name(instrument_id), "python", "-m", "test_watchers.pc", *command]


def talk(instrument_id: str, *command: str) -> str:
    """Run one of the commands of `test_watchers.pc` on a PC, and return what it prints."""
    result = subprocess.run(talk_command(instrument_id, *command), capture_output=True, text=True)
    if result.returncode != 0:
        raise PcOff(result.stderr.strip())
    return result.stdout

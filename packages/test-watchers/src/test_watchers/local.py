"""The web app on this computer, and the test watchers that report to it."""

from __future__ import annotations
import hashlib
import hmac
import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import click
from dotenv import dotenv_values

from test_watchers import containers
from test_watchers.api import Api
from test_watchers.pcs import PCS
from test_watchers.states import RECIPES, State

# This file is in packages/test-watchers/src/test_watchers/.
_REPO = Path(__file__).resolve().parents[4]
_THIS_COMPUTER = {"localhost": "127.0.0.1", "127.0.0.1": "127.0.0.1", "::1": "::1"}

# What to change so that Data Hub shows a state now that it would show after a while.
_BACKDATE = {
    State.UNRESPONSIVE: "UPDATE watchers SET last_heartbeat_at = now() - %s WHERE id = %s",
    State.NEVER_CHECKED_IN: "UPDATE watchers SET created_at = now() - %s WHERE id = %s",
}


def token(auth_secret: str, role: str) -> str:
    """The token of the test watchers (`watcher`) or of the command (`command`).

    `make db-reseed` replaces every token. It works these two out in the same way
    (web/scripts/test-watcher-tokens.ts), so they are valid again once it is done.
    """
    digest = hmac.new(auth_secret.encode(), f"test-watchers:{role}".encode(), hashlib.sha256)
    return f"dhub_{digest.hexdigest()}"


def database_on_this_computer(url: str) -> dict[str, str]:
    """How to connect to the database at *url*, or an error if it is anywhere else."""
    from psycopg2.extensions import parse_dsn

    parts = parse_dsn(url)
    address = _THIS_COMPUTER.get(parts.get("host", ""))
    # `hostaddr` wins over `host`, and can come from the address or from the environment.
    if address is None or parts.get("hostaddr", address) != address:
        raise click.ClickException(
            "DATABASE_URL in web/.env isn't a database on this computer, so nothing was changed."
        )
    return {**parts, "hostaddr": address}


class Local:
    """`--env local`. `staging.Staging` is the other one, and has the same methods, except
    `skip_wait`. Only that one has `resume`."""

    pcs = PCS
    # How long to wait between two looks at a PC.
    pause = 0.5

    def __init__(self) -> None:
        # Like Next.js, a variable that is set wins over the file. `${...}` stays as it is, because
        # the seed does the same, and another AUTH_SECRET would mean other tokens.
        web = {**dotenv_values(_REPO / "web/.env", interpolate=False), **os.environ}
        secret = web.get("AUTH_SECRET") or web.get("BETTER_AUTH_SECRET")
        database_url = web.get("DATABASE_URL")
        if not (secret and database_url):
            raise click.ClickException(
                "Set DATABASE_URL and AUTH_SECRET in web/.env first. "
                "docs/developer/local-development.md has an example."
            )
        self.url = (web.get("BETTER_AUTH_URL") or "http://localhost:3000").rstrip("/")
        parts = urlsplit(self.url)
        if parts.scheme != "http" or parts.hostname not in _THIS_COMPUTER:
            raise click.ClickException(
                f"BETTER_AUTH_URL in web/.env is {self.url}, which isn't this computer."
            )
        self._url_in_container = f"http://host.docker.internal:{parts.port or 80}"
        self._watcher_token = token(secret, "watcher")
        self._database_url = database_url
        self.api = Api(
            self.url,
            token(secret, "command"),
            hints={
                401: "Run `make db-reseed`, which adds the tokens of the test watchers.",
                None: "Is the web app running?",
            },
        )

    def up(self, ref: str | None) -> None:
        if ref is not None:
            raise click.ClickException("--ref is for staging. Local runs the code you have here.")
        containers.up(_REPO, PCS.values(), self._url_in_container, self._watcher_token)

    def down(self) -> None:
        containers.down()

    def ask(self, instrument_id: str, request: dict[str, Any]) -> str:
        return containers.talk(instrument_id, "ask", json.dumps(request)).strip()

    def look(self, instrument_id: str) -> dict[str, Any]:
        return json.loads(containers.talk(instrument_id, "look"))

    def follow(self, instrument_id: str, _request: str) -> dict[str, Any]:
        return self.look(instrument_id)

    def looks(self) -> dict[str, dict[str, Any] | None]:
        """What `look` returns for each PC, or None for one that is off."""

        def look(instrument_id: str) -> dict[str, Any] | None:
            try:
                return self.look(instrument_id)
            except containers.PcOff:
                return None

        with ThreadPoolExecutor(len(self.pcs)) as pool:
            return dict(zip(self.pcs, pool.map(look, self.pcs), strict=True))

    def skip_wait(self, state: State, watcher_id: str) -> None:
        """Make Data Hub show *state* now, by changing a time in the local database."""
        import psycopg2

        age = RECIPES[state].shown_after + timedelta(minutes=1)
        connection = psycopg2.connect(**database_on_this_computer(self._database_url))
        try:
            with connection, connection.cursor() as cursor:
                cursor.execute(_BACKDATE[state], (age, watcher_id))
                if cursor.rowcount == 0:
                    raise click.ClickException(
                        "The watcher isn't in the database that DATABASE_URL names. "
                        "Does the web app use another one?"
                    )
        finally:
            connection.close()

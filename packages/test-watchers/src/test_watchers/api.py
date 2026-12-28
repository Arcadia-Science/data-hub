"""The Data Hub REST calls that the program on a PC and the `test-watchers` command make.

Each side has its own token. The PC's can do what a watcher can. The command's can remove a
watcher and change its settings, and never registers one, because Data Hub refuses those two
to any token that has.
"""

from __future__ import annotations
from collections.abc import Mapping
from typing import Any
from urllib.parse import quote

import requests

from test_watchers.states import Shown


class ApiError(Exception):
    """Data Hub refused a request (*status*), or didn't answer (*status* is None)."""

    def __init__(self, message: str, status: int | None = None, hint: str = "") -> None:
        super().__init__(message)
        self.status = status
        # What the person can do about it.
        self.hint = hint


def shown(instrument: dict[str, Any]) -> Shown:
    """What Data Hub says about *instrument*, one of its own API's instrument objects."""
    connection, watcher = instrument["connection"], instrument["watcher"]
    return Shown(
        connection["state"], connection["reason"], watcher["config_state"] if watcher else None
    )


class Api:
    def __init__(
        self, base_url: str, token: str, hints: Mapping[int | None, str] | None = None
    ) -> None:
        """*hints* says what to do about an error, by status (None for no answer)."""
        self._hints = hints or {}
        self._base_url = f"{base_url.rstrip('/')}/api/v1"
        self._session = requests.Session()
        # The developer's proxy, if they have one, can't reach an app on their own computer.
        self._session.trust_env = False
        self._session.headers["Authorization"] = f"Bearer {token}"

    def _call(self, method: str, path: str, json: Any = None) -> Any:
        try:
            response = self._session.request(
                method, f"{self._base_url}{path}", json=json, timeout=30
            )
        except requests.RequestException as exc:
            message = f"Data Hub isn't answering ({type(exc).__name__})"
            raise ApiError(message, hint=self._hints.get(None, "")) from exc
        if response.ok:
            return response.json()
        try:
            reason = response.json()["error"]["message"]
        except (ValueError, KeyError, TypeError):
            reason = "no reason given"
        status = response.status_code
        raise ApiError(
            f"{method} {path} answered {status}: {reason}", status, self._hints.get(status, "")
        )

    def instruments(self) -> list[dict[str, Any]]:
        return self._call("GET", "/instruments")

    def instrument(self, instrument_id: str) -> dict[str, Any]:
        return self._call("GET", f"/instruments/{quote(instrument_id, safe='')}")

    def newest_revision(self, watcher_id: str) -> dict[str, Any] | None:
        """The last settings change of the watcher, whatever came of it."""
        revisions = self._call("GET", f"/watchers/{watcher_id}/config-revisions?limit=1")["data"]
        return revisions[0] if revisions else None

    # What a watcher's token may do.

    def register(self, instrument_id: str, hostname: str, os_info: str) -> str:
        body = {"instrument_id": instrument_id, "hostname": hostname, "os_info": os_info}
        return self._call("POST", "/watchers/register", body)["watcher_id"]

    def send_settings(self, watcher_id: str, base: int | None, settings: dict[str, Any]) -> None:
        """Save *settings* as a change made on the PC."""
        body = {"base_revision": base, "settings": settings}
        self._call("POST", f"/watchers/{watcher_id}/config-revisions/from-pc", body)

    def heartbeat(self, watcher_id: str, body: dict[str, Any]) -> None:
        self._call("POST", f"/watchers/{watcher_id}/heartbeat", body)

    # What the command's token may do.

    def save_settings(self, watcher_id: str, base: int | None, settings: dict[str, Any]) -> None:
        """Save *settings* as a change made in Data Hub."""
        body = {"base_revision": base, "settings": settings}
        self._call("POST", f"/watchers/{watcher_id}/config-revisions", body)

    def deregister(self, watcher_id: str) -> None:
        self._call("DELETE", f"/watchers/{watcher_id}")

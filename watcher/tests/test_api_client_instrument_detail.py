"""`DataHubClient.get_instrument` reads the instrument detail the watcher checks at start-up.

The watcher reads only the instrument's status from it. Data Hub drops the deprecated
`watcher_count` field from `GET /instruments/{id}` on January 4, 2027, so a reply without
it must parse, or the watcher couldn't start. The tests send real requests through a
`requests` session whose transport is replaced, so the reply is parsed by the client's own
code, from a real `requests.Response`.
"""

from __future__ import annotations
import json
from typing import Any

import pytest
import requests
from requests.adapters import BaseAdapter

from data_hub_watcher.api_client import DataHubClient

DETAIL: dict[str, Any] = {
    "id": "example-instrument",
    "display_name": "Example Instrument",
    "status": "active",
    "instrument_type": "generic",
    "created_at": "2026-01-01T00:00:00.000Z",
    "updated_at": "2026-01-01T00:00:00.000Z",
    "run_count": 3,
    "watcher": None,
    "connection": {"state": "offline", "reason": "no_watcher"},
    "past_watcher_count": 0,
}


class _Adapter(BaseAdapter):
    """Answers every request with a 200 and one JSON body."""

    def __init__(self, body: dict[str, Any]) -> None:
        super().__init__()
        self._body = json.dumps(body)

    def send(
        self,
        request: requests.PreparedRequest,
        stream: bool = False,
        timeout: Any = None,
        verify: Any = True,
        cert: Any = None,
        proxies: Any = None,
    ) -> requests.Response:
        response = requests.Response()
        response.status_code = 200
        response.headers["Content-Type"] = "application/json"
        response._content = self._body.encode()
        response.request = request
        return response

    def close(self) -> None:
        pass


def _client_answering(body: dict[str, Any]) -> DataHubClient:
    client = DataHubClient("http://example.test/api/v1", api_key="dhub_test")
    client._session.mount("http://", _Adapter(body))
    return client


@pytest.mark.parametrize(
    "body",
    [
        pytest.param(DETAIL, id="without watcher_count"),
        pytest.param({**DETAIL, "watcher_count": 0}, id="with watcher_count"),
    ],
)
def test_get_instrument_parses_the_detail(body: dict[str, Any]) -> None:
    detail = _client_answering(body).get_instrument("example-instrument")

    assert detail.id == "example-instrument"
    assert detail.status == "active"
    assert detail.run_count == 3

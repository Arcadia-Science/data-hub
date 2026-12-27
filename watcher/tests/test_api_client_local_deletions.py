"""The requests about deleting local files, as they go over the wire (watcher 1.6.0).

The bodies and replies are the contract with the server's `local-deletions` routes. The tests
send real requests through a `requests` session whose transport is replaced.
"""

from __future__ import annotations
import json
from typing import Any

import pytest
import requests
from pydantic import ValidationError
from requests.adapters import BaseAdapter

from data_hub_watcher.api_client import ApiError, DataHubClient, is_route_missing
from data_hub_watcher.state import LocalDeletionOutcome

WATCHER = "7d0e63a2-7a7c-4d4b-a3c4-0d9b9a3f5c11"
FOLDER = r"D:\Data"


class _Adapter(BaseAdapter):
    """Answers every request with one (status, body), and keeps the requests."""

    def __init__(self, status: int, body: str) -> None:
        super().__init__()
        self._status = status
        self._body = body
        self.sent: list[requests.PreparedRequest] = []

    def send(
        self,
        request: requests.PreparedRequest,
        stream: bool = False,
        timeout: Any = None,
        verify: Any = True,
        cert: Any = None,
        proxies: Any = None,
    ) -> requests.Response:
        self.sent.append(request)
        response = requests.Response()
        response.status_code = self._status
        response._content = self._body.encode()
        response.request = request
        return response

    def close(self) -> None:
        pass

    def request(self) -> tuple[str | None, str | None, Any]:
        """The one request that was sent: its method, path and JSON body."""
        (sent,) = self.sent
        return sent.method, sent.path_url, json.loads(sent.body or b"null")


def _client(answer: object, *, status: int = 200) -> tuple[DataHubClient, _Adapter]:
    client = DataHubClient("http://example.test/api/v1", api_key="dhub_test")
    adapter = _Adapter(status, answer if isinstance(answer, str) else json.dumps(answer))
    client._session.mount("http://", adapter)
    return client, adapter


def _confirm(client: DataHubClient, **changes: Any) -> Any:
    fields: dict[str, Any] = {
        "watch_directory": FOLDER,
        "policy_version": 7,
        "size_bytes": 1048576,
        "crc64nvme": "kUOCn4EZ3xQ=",
        "dry_run": False,
        "dry_run_reason": None,
    }
    return client.confirm_local_deletion(WATCHER, 123, **{**fields, **changes})


def test_the_list_states_the_folder_and_reads_the_files() -> None:
    client, adapter = _client(
        {
            "mode": "delete",
            "policy_version": 7,
            "files": [{"file_id": 123, "relative_path": "run_a/img_001.nd2"}],
        }
    )

    listing = client.list_local_deletions(WATCHER, FOLDER)

    assert adapter.request() == (
        "POST",
        f"/api/v1/watchers/{WATCHER}/local-deletions/list",
        {"watch_directory": FOLDER},
    )
    assert (listing.mode, listing.policy_version) == ("delete", 7)
    assert [(f.file_id, f.relative_path) for f in listing.files] == [(123, "run_a/img_001.nd2")]


def test_a_mode_the_watcher_does_not_know_is_an_unreadable_list() -> None:
    client, _adapter = _client({"mode": "delete_all", "policy_version": 7, "files": []})
    with pytest.raises(ValidationError):
        client.list_local_deletions(WATCHER, FOLDER)


def test_a_server_without_the_routes_is_told_from_an_unknown_watcher() -> None:
    client, _adapter = _client("<html>404</html>", status=404)
    with pytest.raises(ApiError) as missing:
        client.list_local_deletions(WATCHER, FOLDER)
    assert is_route_missing(missing.value)

    client, _adapter = _client({"error": {"code": "NOT_FOUND", "message": "no"}}, status=404)
    with pytest.raises(ApiError) as unknown:
        client.list_local_deletions(WATCHER, FOLDER)
    assert not is_route_missing(unknown.value)


@pytest.mark.parametrize(
    ("dry_run", "reason"), [(False, None), (True, None), (True, "environment")]
)
def test_the_confirm_sends_every_field_of_the_contract(dry_run: bool, reason: str | None) -> None:
    client, adapter = _client({"go": False, "dry_run": dry_run, "reason": "dry_run"})

    reply = _confirm(client, dry_run=dry_run, dry_run_reason=reason)

    assert adapter.request() == (
        "POST",
        f"/api/v1/watchers/{WATCHER}/local-deletions/123/confirm",
        {
            "watch_directory": FOLDER,
            "policy_version": 7,
            "size_bytes": 1048576,
            "crc64nvme": "kUOCn4EZ3xQ=",
            "dry_run": dry_run,
            "dry_run_reason": reason,
        },
    )
    assert (reply.go, reply.dry_run, reply.reason) == (False, dry_run, "dry_run")


def test_a_go_is_read() -> None:
    client, _adapter = _client({"go": True, "dry_run": False, "reason": None})
    assert _confirm(client).go is True


@pytest.mark.parametrize(
    "answer",
    [
        {},
        {"go": True},
        {"go": "true", "dry_run": False},
        {"go": 1, "dry_run": False},
        {"go": True, "dry_run": None},
        {"dry_run": False},
        [],
        "null",
        "",
        "<html>go</html>",
    ],
)
def test_a_reply_that_is_not_exactly_a_go_is_an_error(answer: object) -> None:
    # Only the JSON value `true` is a permission to delete.
    client, _adapter = _client(answer)
    with pytest.raises(ValueError):
        _confirm(client)


def test_the_results_carry_every_field_and_return_what_was_acknowledged() -> None:
    client, adapter = _client({"acknowledged": [1, 3]})

    acknowledged = client.report_local_deletion_results(
        WATCHER,
        [
            LocalDeletionOutcome(1, "run_a/a.tif", FOLDER, 7, "deleted"),
            LocalDeletionOutcome(2, "run_a/b.tif", FOLDER, 7, "kept", "locked"),
            LocalDeletionOutcome(3, "run_a/c.tif", FOLDER, 8, "not_found", dry_run=True),
        ],
    )

    assert acknowledged == [1, 3]
    common = {"watch_directory": FOLDER, "policy_version": 7, "dry_run": False}
    assert adapter.request() == (
        "POST",
        f"/api/v1/watchers/{WATCHER}/local-deletions/results",
        {
            "results": [
                {**common, "file_id": 1, "outcome": "deleted", "reason": None},
                {**common, "file_id": 2, "outcome": "kept", "reason": "locked"},
                {
                    "file_id": 3,
                    "outcome": "not_found",
                    "reason": None,
                    "dry_run": True,
                    "watch_directory": FOLDER,
                    "policy_version": 8,
                },
            ]
        },
    )


@pytest.mark.parametrize("folder", [FOLDER, None])
def test_an_upload_request_states_the_folder_when_there_is_one(folder: str | None) -> None:
    client, adapter = _client({"s3_bucket": "b", "s3_key": "k", "file_id": 1})

    client.request_upload_url(
        "inst", "RUN1", "a.csv", relative_path="RUN1/a.csv", watch_directory=folder
    )

    _method, _path, body = adapter.request()
    assert body == {
        "filename": "a.csv",
        "relative_path": "RUN1/a.csv",
        **({"watch_directory": folder} if folder else {}),
    }

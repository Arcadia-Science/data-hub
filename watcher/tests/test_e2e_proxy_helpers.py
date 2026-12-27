"""Tests for the end-to-end helpers that wait before a test looks: ``hold_queue``,
``seen_to_exist`` and ``ServerView.settled_events``."""

from __future__ import annotations
import sys
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
import requests

from data_hub_shared.testing_proxy import FaultProxy

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e"))

from e2e_support.drivers import WatcherDriver
from e2e_support.proxy_helpers import hold_queue
from e2e_support.server import ServerView
from e2e_support.waiting import WaitTimeout, seen_to_exist


class _Ok(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass

    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()


@pytest.fixture
def proxy() -> Iterator[FaultProxy]:
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), _Ok)
    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    with FaultProxy(f"http://127.0.0.1:{upstream.server_address[1]}") as running:
        yield running
    upstream.shutdown()
    upstream.server_close()


def test_hold_queue_returns_only_once_a_poll_has_been_refused(proxy: FaultProxy) -> None:
    url = f"{proxy.base_url}/api/v1/watchers/w/upload-queue"
    assert requests.get(url, timeout=10).status_code == 200  # A poll from before the hold.

    with ThreadPoolExecutor(max_workers=1) as pool:
        holding = pool.submit(hold_queue, proxy)
        while not holding.done():
            requests.get(url, timeout=10)
        hold = holding.result()

    assert hold.hits >= 1
    assert requests.get(url, timeout=10).status_code == 503


def test_seen_to_exist_remembers_a_file_that_is_gone_again(tmp_path: Path) -> None:
    path = tmp_path / "marker"
    with seen_to_exist(path) as seen:
        assert not seen.is_set()
        path.touch()
        assert seen.wait(10)
        path.unlink()
    assert seen.is_set()


class _SavedEvents:
    """A driver whose saved events are sent after ``reads_until_sent`` reads."""

    watcher_id = "w"

    def __init__(self, reads_until_sent: int) -> None:
        self.reads_left = reads_until_sent

    def state_query(self, sql: str) -> list[tuple[Any, ...]]:
        self.reads_left -= 1
        return [(1,)] if self.reads_left >= 0 else []


def _server_with(events: list[str]) -> ServerView:
    server = ServerView(env=cast(Any, SimpleNamespace()))
    server.events = cast(Any, lambda *args, **kwargs: list(events))
    server.dump = cast(Any, lambda *args, **kwargs: "")
    return server


def test_settled_events_reads_once_the_queued_events_are_sent() -> None:
    pc = _SavedEvents(reads_until_sent=3)
    server = _server_with([])
    server.events = cast(Any, lambda *args, **kwargs: [] if pc.reads_left >= 0 else ["late"])

    assert server.settled_events(cast(WatcherDriver, pc)) == ["late"]


def test_settled_events_fails_while_an_event_stays_unsent() -> None:
    pc = _SavedEvents(reads_until_sent=10**9)

    with pytest.raises(WaitTimeout, match="send the events"):
        _server_with([]).settled_events(cast(WatcherDriver, pc), timeout=0.3)

---
title: Instrument responses drop the last deprecated watcher fields
docs: https://datahub.arcadiascience.com/docs/api#instrument-connection
---

`GET /instruments/:id` no longer returns `watcher_count`. Read `watcher`, which is `null` when the instrument has no active watcher.

Instrument results from `GET /search` and the `global_search` tool no longer return `watcherStatus` or `lastWatcherHeartbeatAt`. Read `connection`, and the instrument's `watcher`, instead.

Watchers before 1.4.8 read `watcher_count` when they start, so they can't start now. Set **Latest version** to 1.4.8 or later in **Settings → Watchers** so that every watcher updates. [Roll out watcher releases](https://datahub.arcadiascience.com/docs/watcher-releases) says how.

---
title: The instrument tools drop their deprecated watcher fields, and the rest go on January 4, 2027
docs: https://datahub.arcadiascience.com/docs/api#instrument-connection
---

The `list_instruments` and `get_instrument` tools no longer return `watcherCount`, `watchersOnline`, `watchersOffline`, `hasDeregisteredWatcher`, `lastWatcherHeartbeatAt`, the top-level `filePatterns`, or the `activeWatcher*` fields. The `get_system_status` tool no longer returns `watcherStatus` for its instruments.

Read these instead:

- `watcher` for the instrument's active watcher, with its `id`, `hostname`, `watchDirectory`, `filePatterns`, and `lastHeartbeatAt`
- `connection` for whether new files can reach Data Hub, and why not
- `pastWatcherCount` for how many deregistered watchers the instrument has had

On Monday, January 4, 2027, Data Hub removes the last deprecated watcher fields:

- REST `GET /instruments/:id` drops `watcher_count`. Read `watcher`, which is `null` when the instrument has no active watcher.
- Instrument results from `GET /search` and the `global_search` tool drop `watcherStatus` and `lastWatcherHeartbeatAt`. Read `connection`, and the instrument's `watcher`, instead.

Watchers before 1.4.8 read `watcher_count` when they start, and can't start without it. Before January 4, 2027, an admin needs to set **Latest version** to 1.4.8 or later in **Settings → Watchers** so that every watcher updates. [Roll out watcher releases](https://datahub.arcadiascience.com/docs/watcher-releases) says how.

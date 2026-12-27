---
title: Settings changed on the instrument PC become config revisions
docs: https://datahub.arcadiascience.com/docs/manage-watchers
---

Data Hub is getting ready for watcher 1.5.0, which keeps a watcher's settings only in Data Hub. A change made on the instrument PC with `data-hub-watcher config edit` will be saved as a pending revision, and the running watcher will apply it the same way it applies a change saved in Data Hub, without a restart. Watchers before 1.5.0 work as before.

On a watcher's **Settings** tab, a pending change sent from the PC says it came from "Someone at the instrument PC". For a watcher on 1.5.0 or later, the tab no longer shows the raw `config.yaml`, because that copy stops being updated.

For a watcher on 1.5.0 or later, instrument pages, instrument API responses and the instrument tools take the folder, file patterns and upload mode from the settings revision the watcher runs, instead of the `config.yaml` it last pushed.

The REST API has a new route for watcher 1.5.0, `POST /watchers/{watcherId}/config-revisions/from-pc`. Only the watcher's own token can call it. The `config_yaml` and `config_checksum` fields of `GET /watchers/{watcherId}` are deprecated: read the settings from `GET /watchers/{watcherId}/config-revisions` instead. In the `get_watcher` tool, `configYaml` and `configChecksum` are deprecated, and the new `appliedConfigRevisionDetail` gives the settings the watcher runs. The deprecated fields will be removed once every watcher runs 1.5.0 or later.

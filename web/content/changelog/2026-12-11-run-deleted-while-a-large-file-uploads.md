---
title: A run deleted while a large file uploads is reported once
docs: https://datahub.arcadiascience.com/docs/troubleshoot-a-watcher#a-run-was-deleted-on-data-hub
---

When a run was deleted while one of its large files uploaded in parts, the watcher recorded a failed upload, and the unfinished upload stayed in storage for 7 days.

Now every watcher cancels the unfinished upload. Watcher 1.4.7 also records one event for the run instead of a failed upload. An admin rolls it out by setting **Latest version** to 1.4.7 in **Settings → Watchers**.

In the API, the multipart part-URL and complete requests now return a 409 with the reason `run_deleted` for a deleted run, and the abort works for one.

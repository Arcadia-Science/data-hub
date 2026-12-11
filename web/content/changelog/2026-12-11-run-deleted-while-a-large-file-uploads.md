---
title: A run deleted while a large file uploads is reported once
docs: https://datahub.arcadiascience.com/docs/troubleshoot-a-watcher#a-run-was-deleted-on-data-hub
---

When a run was deleted while one of its large files uploaded in parts, the watcher recorded a failed upload for the file, and the unfinished upload stayed in storage for 7 days.

Now every watcher cancels that unfinished upload at once. Watcher 1.4.7 also records one event for the run instead of a failed upload, as it does for the run's other files. An admin rolls it out by setting **Latest version** to 1.4.7 in **Settings → Watchers**.

In the API, a request for part URLs or to finish a multipart upload of a deleted run's file now returns a 409 with the reason `run_deleted`, and `DELETE /files/{fileId}/multipart-upload` works for a deleted run.

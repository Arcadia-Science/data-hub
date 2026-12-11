---
title: Reprocessing a run skips files its processor doesn't read
docs: https://datahub.arcadiascience.com/docs/instrument-preprocessing#why-an-upload-produces-nothing
---

Reprocessing a whole run no longer marks files **Failed** when the instrument type's processor doesn't read them. For example, a TapeStation run's CSVs keep their status, and only its PDFs are queued. This covers **Reprocess** in the runs list, the run reprocess endpoint, and the `reprocess_run` tool. Skipped files aren't counted in `files_queued` or `files_failed`, and the **Reprocess** window says it queues "up to" its file count. Selecting those files on the run page and choosing **Reprocess** still marks them **Failed**.

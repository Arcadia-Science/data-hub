---
title: Watchers can delete uploaded files from the instrument PC
docs: https://datahub.arcadiascience.com/docs/delete-files-from-instrument-pcs
---

Admins can now have a watcher delete a run's files from the instrument PC once they're in Data Hub and the run has been quiet for a set number of days, from 1 to 365. The files stay in Data Hub, where you can open and download them as before. Files that were uploaded before this change are included, except any that Data Hub can't compare with their uploaded copy. This is off for every instrument until an admin turns it on.

To set it up, open the watcher's page, choose **Settings**, and then **Edit** on the **Delete from the instrument PC** card. Start with **Dry run**, which counts what would be deleted and what would be kept, and deletes nothing. When the totals look right, switch to **Delete**, which asks you to confirm. Right before each delete, Data Hub checks that the file on the PC is exactly the same as the uploaded copy. A file that isn't uploaded, or that has changed since, stays on the PC.

The run page shows when a run's files leave the PC, and when they were deleted or found to be gone already. A file that was kept shows the reason. The watcher's **Activity** tab lists what was deleted and who changed the setting. When a new watcher registers for an instrument set to **Delete**, for example on a replaced PC, the instrument goes back to **Dry run** until an admin switches it back.

Admins can also change the setting through the API, with `PUT /instruments/{instrumentId}/local-retention`, or through an AI assistant, with the `set_local_retention` tool.

This needs watcher 1.6.0. **Dry run** and **Delete** can't be saved for an instrument until its watcher is on that version. An admin rolls out the new watcher by setting **Latest version** to 1.6.0 in **Settings → Watchers**. Watchers then upgrade themselves.

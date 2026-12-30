---
title: The Linear page has a new layout, and the software factory setting is gone
docs: https://datahub.arcadiascience.com/docs/integrations#linear-after-setup
---

**Settings → Integrations → Linear** now looks like the Slack page. Once Linear is set up, each saved value has its own row, and a button such as **Change** or **Replace** opens a small form for just that part. **Send test report** and **View in Linear** are at the top, and **Disconnect** is under **Danger zone**. Setting up Linear for the first time is still a list of four steps, and you can now skip the one for status updates and come back to it.

On **Settings → Integrations**, Linear now says **Needs attention** when Data Hub is rejecting the updates Linear sends, or can’t read a saved secret. The Linear page says what to do about it.

The setting **Start the software factory for new reports** is gone. On the production Data Hub, every new report now gets the `app:data-hub` label in Linear instead. It puts the report in the software factory’s Inbox, where it waits until a person starts it. Nothing starts by itself. Staging and other sites never add the label.

**Settings → Feedback** gives report titles more room, and shows its counts on **Open** and **Closed** tabs like the other settings pages.

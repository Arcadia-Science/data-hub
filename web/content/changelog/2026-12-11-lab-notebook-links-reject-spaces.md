---
title: Lab notebook links can't contain spaces
docs: https://datahub.arcadiascience.com/docs/lab-notebooks#lab-notebook-rules
---

Data Hub now refuses a lab notebook link with a space inside it and says "Links can't contain spaces." Before, a stray space in the middle of a link, such as in a Notion page ID, was saved as `%20`. That link didn't open the page, and it didn't match the lab notebook that already had the page, so a run could end up in a second, broken lab notebook.

This covers creating and editing a lab notebook in the web app, in the REST API, and with the AI assistant's `create_lab_notebook` and `update_lab_notebook` tools. In the **Add to lab notebook** window, a pasted link with a space inside shows the same message. Spaces at the start or end of a link are still removed, and a link that already has `%20` in it still works.

A lab notebook saved earlier with a broken link keeps it. In the **⋯** menu on its page, choose **Edit details** to fix the link, or **Delete**.

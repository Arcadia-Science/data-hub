---
title: The AI assistant gets a short message when a request fails
docs: https://datahub.arcadiascience.com/docs/mcp/tools
---

When the AI assistant's request to Data Hub fails because of an unexpected server error, the assistant now gets a short message that says what to do next. Before, the message could include internal server details. Those details now stay in the server logs.

If nothing was saved, the message says to try again in a minute. If the request may have saved some changes before it failed, the message says so and tells the assistant to check what was saved before it tries again.

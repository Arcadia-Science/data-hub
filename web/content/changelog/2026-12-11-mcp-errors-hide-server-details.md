---
title: The AI agent gets a short message when a request fails
docs: https://datahub.arcadiascience.com/docs/mcp/tools
---

When the AI agent's request to Data Hub fails because of an unexpected server error, the agent now gets a short message that says what to do next. Before, the message could include internal server details. Those details now stay in the server logs.

If nothing was saved, the message says to try again in a minute. If the request may have saved some changes before it failed, the message says so and tells the agent to check what was saved before it tries again.

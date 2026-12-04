---
title: The API says when the database is busy
docs: https://datahub.arcadiascience.com/docs/api#error-responses
---

When the database is too busy to answer, the REST API now returns a 503 with the code `SERVICE_UNAVAILABLE` instead of an empty 500. Nothing was saved, so you can send the same request again after the number of seconds in the `Retry-After` header. The API also stops waiting on a busy database sooner, after about 20 seconds.

The AI assistant gets the same answer as a tool error: "The database is busy. Try again in 10 seconds."

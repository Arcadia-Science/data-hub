---
title: Data Hub checks which Google accounts can sign in
docs: https://datahub.arcadiascience.com/docs/security#who-can-sign-in
---

Data Hub now checks every Google sign-in against a list of allowed Google Workspace domains. An account from another domain, or a personal Google account, can't sign in. The login page says why, and signing in again lets you choose another account. Before this, Data Hub let in any account that Google accepted.

**Whoever runs your deployment has to set the list before upgrading.** It is the `ALLOWED_EMAIL_DOMAINS` environment variable, for example `example.com`, with commas between domains. Until it's set, nobody can sign in with Google. `*` allows any Google account.

People who are already signed in stay signed in, because only new sign-ins are checked.

---
title: Watcher 1.5.0 keeps its settings in Data Hub
docs: https://datahub.arcadiascience.com/docs/watcher-releases#v1-5-0
---

Watcher 1.5.0 keeps a watcher's settings, such as its watch folder and file patterns, only in Data Hub. `config.yaml` on the instrument PC keeps only how to reach Data Hub. The first time 1.5.0 starts, it moves the settings out of `config.yaml` into Data Hub, so nobody needs to do anything on the PC.

A change made on the PC with `data-hub-watcher config edit` now applies within about a minute, without a restart, the same way as a change saved on the watcher's **Settings** tab. `config edit` waits for the watcher and says whether it applied the change. `config open` is gone.

A watcher with no settings, on the PC or in Data Hub, now shows as **Waiting: no settings** instead of **Waiting: folder not found**, and its instrument's notice says to run `data-hub-watcher config edit` on the instrument PC. A watcher that couldn't load its settings shows as **Waiting: settings not loaded**, and tries again at each check-in.

Rolling back a watcher from 1.5.0 to an older version needs a visit to each PC, because the older version reads its settings from `config.yaml`. [Roll back](https://datahub.arcadiascience.com/docs/watcher-releases#roll-back) says how.

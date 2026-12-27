// Gates server behavior on the watcher version sent with each request.
// A missing or unreadable `X-Data-Hub-Watcher-Version` keeps the previous
// behavior. The header is not the heartbeat version: upload requests carry
// no watcher id, and the stored version lags right after an upgrade.
// Delete a feature once `min_supported_version` reaches it.

import { isAtLeast } from "@/lib/api/watcher-versions";

export const WATCHER_VERSION_HEADER = "x-data-hub-watcher-version";

export const WATCHER_FEATURES = {
  // Same-named files from different folders are stored under a folder-hash
  // name instead of being dropped. Watchers older than this still upload by
  // bare filename, so renaming for them would leave a record nobody uploads.
  renameDuplicateFilenames: "1.1.0",
  // Files of 100 MB or more are uploaded as parts. Older watchers still get
  // one URL, and files over 5 GB are refused until the watcher is updated.
  multipartUpload: "1.2.0",
  // Admins can edit the watcher's config from Data Hub. Gated on the stored
  // `watchers.watcher_version` (from the heartbeat), not the request header,
  // because the edit comes from an admin rather than the watcher.
  remoteConfig: "1.4.0",
  // The watcher keeps its settings in config revisions only. It sends edits
  // made on the PC to `POST …/config-revisions/from-pc` and no longer pushes
  // `config.yaml` after applying a revision, so the result route does the
  // folder-change work that the push did. The Settings tab reads this from
  // the stored `watchers.watcher_version` to hide the raw YAML.
  settingsFromServer: "1.5.0",
  // The watcher asks which uploaded files to delete from the instrument PC,
  // and confirms each one. For an older watcher the three `local-deletions`
  // routes act as if the instrument's retention mode were `off`.
  localDeletion: "1.6.0",
} as const satisfies Record<string, string>;

export type WatcherFeature = keyof typeof WATCHER_FEATURES;

export interface WatcherClient {
  supports: (feature: WatcherFeature) => boolean;
  version: string | null;
}

export function watcherClientFrom(request: Request): WatcherClient {
  const raw = request.headers.get(WATCHER_VERSION_HEADER);
  const version = raw?.trim() ? raw.trim() : null;
  return {
    version,
    supports(feature) {
      return isAtLeast(version, WATCHER_FEATURES[feature]);
    },
  };
}

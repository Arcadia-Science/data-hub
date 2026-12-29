// The instrument's retention setting and the PC copies of runs and files, in the
// shapes the REST API and the MCP tools answer with. `files.local_folder` is in
// none of them: a folder on an instrument PC can hold a person's name.

import type { SavedRetentionPolicy } from "@/lib/api/local-deletion/policy";
import type { files } from "@/lib/db/schema";
import type { LocalCopy } from "@/lib/runs/local-copy";

export function retentionToRest(policy: SavedRetentionPolicy) {
  return {
    mode: policy.mode,
    days: policy.days,
    policy_version: policy.version,
    updated_at: policy.updatedAt,
  };
}

export function retentionToMcp(policy: SavedRetentionPolicy) {
  return {
    mode: policy.mode,
    days: policy.days,
    policyVersion: policy.version,
    updatedAt: policy.updatedAt,
  };
}

export function localCopyToRest(copy: LocalCopy) {
  return {
    state: copy.state,
    date: copy.date,
    files_deleted: copy.filesDeleted,
    files_not_found: copy.filesNotFound,
    files_kept: copy.filesKept,
    files_not_uploaded: copy.filesNotUploaded,
    files_unchecked: copy.filesUnchecked,
  };
}

type FileLocalCopy = Pick<
  typeof files.$inferSelect,
  "localKeptReason" | "localState" | "localStateAt"
>;

export function fileLocalCopyToRest(file: FileLocalCopy) {
  return {
    local_state: file.localState,
    local_kept_reason: file.localKeptReason,
    local_state_at: file.localStateAt,
  };
}

export function fileLocalCopyToMcp(file: FileLocalCopy) {
  return {
    localState: file.localState,
    localKeptReason: file.localKeptReason,
    localStateAt: file.localStateAt,
  };
}

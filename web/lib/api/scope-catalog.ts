import type { Scope } from "@/lib/api/scopes";

// Human-facing copy for each scope, consumed by the token modal's per-scope
// tooltips and the live "this token can…" summary. `destructive` drives the
// warning styling so admins can spot delete/reset grants at a glance.
export interface ScopeMeta {
  description: string;
  destructive: boolean;
  label: string;
}

export const SCOPE_METADATA: Record<Scope, ScopeMeta> = {
  "instruments:read": {
    label: "View instruments",
    description: "Read instruments, dashboard status, and file patterns.",
    destructive: false,
  },
  "instruments:write": {
    label: "Manage instruments",
    description: "Create instruments and edit their configuration.",
    destructive: false,
  },
  "runs:read": {
    label: "View runs",
    description:
      "Read and search runs, their files, comments, attributions, and lab notebook links.",
    destructive: false,
  },
  "runs:create": {
    label: "Create runs",
    description: "Create run records.",
    destructive: false,
  },
  "runs:update": {
    label: "Edit runs",
    description: "Update run metadata.",
    destructive: false,
  },
  "runs:delete": {
    label: "Delete runs",
    description: "Soft-delete and restore runs.",
    destructive: true,
  },
  "runs:reprocess": {
    label: "Reprocess runs",
    description: "Re-run the processing workflow for a run.",
    destructive: true,
  },
  "runs:upload": {
    label: "Upload to runs",
    description: "Request presigned S3 URLs to upload files to a run.",
    destructive: false,
  },
  "runs:comment": {
    label: "Comment on runs",
    description:
      "Post run comments as this token, and edit or delete the ones it posted.",
    destructive: false,
  },
  "lab-notebooks:write": {
    label: "Manage lab notebooks",
    description:
      "Create, edit, delete, and restore lab notebooks, and add runs to them or remove runs from them.",
    destructive: true,
  },
  "files:read": {
    label: "View files",
    description: "Read file metadata and download files and run archives.",
    destructive: false,
  },
  "files:create": {
    label: "Create files",
    description: "Register file records against a run.",
    destructive: false,
  },
  "files:update": {
    label: "Edit files",
    description: "Update file metadata and upload state.",
    destructive: false,
  },
  "files:delete": {
    label: "Delete files",
    description: "Delete and restore files in a run.",
    destructive: true,
  },
  "files:reprocess": {
    label: "Reprocess files",
    description: "Re-run the processing workflow for a file.",
    destructive: true,
  },
  "watchers:read": {
    label: "View watchers",
    description: "Read watcher status, heartbeats, and upload queues.",
    destructive: false,
  },
  "watchers:report": {
    label: "Report as watcher",
    description: "Register, heartbeat, send events, and push watcher config.",
    destructive: false,
  },
  "watchers:admin": {
    label: "Administer watchers",
    description:
      "Delete watchers and change their config, including which folder on the instrument PC they upload from. Set whether a watcher deletes uploaded files from its PC. Changing either needs this scope listed explicitly; legacy * and watchers:write tokens can't.",
    destructive: true,
  },
  "archive-jobs:read": {
    label: "View archive jobs",
    description: "Read run-archive job status.",
    destructive: false,
  },
  "archive-jobs:write": {
    label: "Update archive jobs",
    description: "Update run-archive job status (Lambda callback).",
    destructive: false,
  },
  "notifications:create": {
    label: "Send notifications",
    description: "Send notifications to users, optionally about a run.",
    destructive: false,
  },
};

export interface ScopePreset {
  description: string;
  id: string;
  label: string;
  scopes: Scope[];
}

// Curated starting points offered above the granular grid. Machine presets
// (Watcher, Lambda) mirror the exact endpoints those agents call so a token
// minted from them is already least-privilege. Custom (no preset) leaves the
// grid untouched for fine-tuning.
export const SCOPE_PRESETS: ScopePreset[] = [
  {
    id: "read-only",
    label: "Read-only",
    description: "View everything, change nothing.",
    scopes: [
      "instruments:read",
      "runs:read",
      "files:read",
      "watchers:read",
      "archive-jobs:read",
    ],
  },
  {
    id: "watcher",
    label: "Watcher",
    description: "For a watcher agent reporting runs and uploads.",
    scopes: [
      "instruments:read",
      "instruments:write",
      "watchers:read",
      "watchers:report",
      "runs:create",
      "runs:update",
      "runs:upload",
      "files:update",
    ],
  },
  {
    id: "lambda",
    label: "Lambda",
    description: "For the processing Lambda writing runs and file results.",
    scopes: [
      "instruments:read",
      "runs:read",
      "runs:create",
      "runs:update",
      "files:create",
      "files:update",
      "archive-jobs:write",
    ],
  },
];

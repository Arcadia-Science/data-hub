import { z } from "zod";
import {
  bearerSecurity,
  ErrorBody,
  errorResponses,
  jsonResponse,
  registry,
  watcherIdParam,
} from "../registry";
import {
  localDeletionConfirmBody,
  localDeletionConfirmResponse,
  localDeletionListBody,
  localDeletionListResponse,
  localDeletionResultsBody,
  localDeletionResultsResponse,
} from "../schemas/local-deletion";
import {
  createPcConfigRevisionBody,
  createWatcherConfigRevisionBody,
  heartbeatBody,
  pcConfigRevisionCreated,
  registerWatcherBody,
  uploadFailuresBody,
  uploadFailuresResponse,
  watcherChecksumResponse,
  watcherConfigBody,
  watcherConfigPushResponse,
  watcherConfigRevision,
  watcherConfigRevisionResultBody,
  watcherConfigRevisionsListResponse,
  watcherDeleted,
  watcherDetail,
  watcherEventBody,
  watcherEventCreated,
  watcherEventsListResponse,
  watcherHeartbeatAck,
  watcherHeartbeatsListResponse,
  watcherListResponse,
  watcherRegistered,
  watcherUpdateCheckResponse,
  watcherUploadQueueResponse,
} from "../schemas/watchers";

const watcherParams = z.object({ watcherId: watcherIdParam });
const body = (schema: z.ZodType) => ({
  content: { "application/json": { schema } },
});
const responses = (description: string, schema: z.ZodType = z.unknown()) => ({
  200: jsonResponse(description, schema),
  ...errorResponses(),
});
const PAT_ONLY = " PAT only; browser sessions are rejected.";

// What a route says about a deregistered watcher, for the two routes that tell
// one from a watcher ID that does not exist.
const DEREGISTERED_NOTE =
  "A watcher that was deregistered gets a 404 with the error code `WATCHER_DEREGISTERED`; a watcher ID that does not exist gets `NOT_FOUND`.";
const DEREGISTERED_404 =
  "The watcher does not exist (error code `NOT_FOUND`), or was deregistered (error code `WATCHER_DEREGISTERED`).";

const operation = (
  method: "get" | "post" | "put" | "delete",
  path: string,
  operationId: string,
  summary: string,
  scope: string,
  responseSchema: z.ZodType,
  request?: object,
  patOnly = false,
  deregisteredNote?: string
) =>
  registry.registerPath({
    method,
    path,
    operationId,
    summary,
    description: `Requires scope \`${scope}\`.${patOnly ? PAT_ONLY : ""}${deregisteredNote ? ` ${deregisteredNote}` : ""}`,
    tags: ["Watchers"],
    security: bearerSecurity,
    ...(request ? { request } : {}),
    responses: {
      ...responses(`${summary}.`, responseSchema),
      ...(deregisteredNote
        ? { 404: jsonResponse(DEREGISTERED_404, ErrorBody) }
        : {}),
    },
  });

operation(
  "get",
  "/watchers",
  "listWatchers",
  "List watchers",
  "watchers:read",
  watcherListResponse,
  {
    query: z.object({
      instrument_id: z.string().optional(),
      status: z
        .enum(["registered", "watching", "stopped", "waiting", "stale"])
        .optional(),
      include_deleted: z.coerce.boolean().optional(),
    }),
  }
);
registry.registerPath({
  method: "post",
  path: "/watchers/register",
  operationId: "registerWatcher",
  summary: "Register a watcher",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { body: body(registerWatcherBody) },
  responses: {
    201: jsonResponse("Registered watcher.", watcherRegistered),
    ...errorResponses(),
  },
});
operation(
  "get",
  "/watchers/{watcherId}",
  "getWatcher",
  "Get a watcher",
  "watchers:read",
  watcherDetail,
  { params: watcherParams },
  false,
  `${DEREGISTERED_NOTE} Any caller with this scope gets it, as it can already list deregistered watchers.`
);
operation(
  "delete",
  "/watchers/{watcherId}",
  "deleteWatcher",
  "Deregister a watcher",
  "watchers:admin",
  watcherDeleted,
  { params: watcherParams }
);
operation(
  "put",
  "/watchers/{watcherId}/config",
  "updateWatcherConfig",
  "Update watcher configuration",
  "watchers:report",
  watcherConfigPushResponse,
  { params: watcherParams, body: body(watcherConfigBody) },
  true
);
operation(
  "get",
  "/watchers/{watcherId}/config-checksum",
  "getWatcherConfigChecksum",
  "Get watcher configuration checksum",
  "watchers:read",
  watcherChecksumResponse,
  { params: watcherParams },
  true
);
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/events",
  operationId: "createWatcherEvent",
  summary: "Report a watcher event",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected. Event types that only Data Hub writes, such as `upload_requests_cancelled`, are rejected with a 400 error. The event list still returns them.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { params: watcherParams, body: body(watcherEventBody) },
  responses: {
    201: jsonResponse("Created event.", watcherEventCreated),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "get",
  path: "/watchers/{watcherId}/events",
  operationId: "listWatcherEvents",
  summary: "List watcher events",
  description:
    "Requires scope `watchers:read`. Newest first by `timestamp`. Some events are running totals: `local_files_deleted`, `local_files_kept`, and the `error` events whose `details.kind` is `local_file_not_confirmed` or `local_deletion_without_go`. Such an event keeps its `id` and `created_at`, and its `message`, `details` and `timestamp` change each time the count goes up.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { params: watcherParams },
  responses: responses("List watcher events.", watcherEventsListResponse),
});
operation(
  "post",
  "/watchers/{watcherId}/heartbeat",
  "recordWatcherHeartbeat",
  "Record a watcher heartbeat",
  "watchers:report",
  watcherHeartbeatAck,
  { params: watcherParams, body: body(heartbeatBody) },
  true,
  `${DEREGISTERED_NOTE} Only a token that may act for the watcher (the token it is bound to, or one that could take it over) gets \`WATCHER_DEREGISTERED\`; any other token gets \`NOT_FOUND\`. Watcher 1.4.3 and later stop after three \`WATCHER_DEREGISTERED\` replies in a row.`
);
operation(
  "get",
  "/watchers/{watcherId}/heartbeats",
  "listWatcherHeartbeats",
  "List watcher heartbeats",
  "watchers:read",
  watcherHeartbeatsListResponse,
  { params: watcherParams }
);
operation(
  "get",
  "/watchers/{watcherId}/upload-queue",
  "getWatcherUploadQueue",
  "Get watcher upload queue",
  "watchers:read",
  watcherUploadQueueResponse,
  { params: watcherParams },
  true
);
operation(
  "post",
  "/watchers/{watcherId}/upload-failures",
  "reportWatcherUploadFailures",
  "Report files the watcher gave up on",
  "watchers:report",
  uploadFailuresResponse,
  { params: watcherParams, body: body(uploadFailuresBody) },
  true
);
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/local-deletions/list",
  operationId: "listWatcherLocalDeletions",
  summary: "List files to check for deletion from the instrument PC",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected. Watcher 1.6.0 and later call it every minute. It returns the instrument's retention mode and up to 20 uploaded files whose run has been quiet for the set number of days, and that came from the folder in the request. The watcher hashes each file and asks `POST /watchers/{watcherId}/local-deletions/{fileId}/confirm` before it deletes anything. The first requests for an instrument also record the folder on files uploaded before watcher 1.6.0. A request without `X-Data-Hub-Watcher-Version: 1.6.0` or later is told `off`.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { params: watcherParams, body: body(localDeletionListBody) },
  responses: responses("The mode and the files.", localDeletionListResponse),
});
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/local-deletions/{fileId}/confirm",
  operationId: "confirmWatcherLocalDeletion",
  summary: "Ask whether to delete a file from the instrument PC",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected. The watcher calls it after hashing the file. Data Hub checks everything again and compares the size and checksum with what S3 has for the object at that moment. `go: true` is the only permission to delete, for this file and now. Returns 503 when S3 didn't answer: keep the file, and ask again later.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: {
    params: watcherParams.extend({ fileId: z.number().int().positive() }),
    body: body(localDeletionConfirmBody),
  },
  responses: {
    ...responses("The decision.", localDeletionConfirmResponse),
    503: {
      ...errorResponses()[503],
      description:
        "S3 or the database didn't answer, and nothing was recorded about the file. Keep it, and ask again later.",
    },
  },
});
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/local-deletions/results",
  operationId: "reportWatcherLocalDeletions",
  summary: "Report what happened to files on the instrument PC",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected. Reporting the same result twice is safe.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { params: watcherParams, body: body(localDeletionResultsBody) },
  responses: responses(
    "The files that need no further report.",
    localDeletionResultsResponse
  ),
});
operation(
  "get",
  "/watchers/{watcherId}/update-check",
  "checkWatcherUpdate",
  "Check watcher update availability",
  "watchers:read",
  watcherUpdateCheckResponse,
  { params: watcherParams },
  true
);

const revisionParams = z.object({
  watcherId: watcherIdParam,
  revision: z.number().int().positive(),
});

operation(
  "get",
  "/watchers/{watcherId}/config-revisions",
  "listWatcherConfigRevisions",
  "List watcher config revisions",
  "watchers:read",
  watcherConfigRevisionsListResponse,
  {
    params: watcherParams,
    query: z.object({
      limit: z.number().int().min(1).max(200).optional(),
    }),
  }
);
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/config-revisions",
  operationId: "createWatcherConfigRevision",
  summary: "Change a watcher's config",
  description:
    "Requires a token that lists `watchers:admin` explicitly; legacy tokens with `*` or `watchers:write` get 403. Browser sessions must belong to an admin. A token that registered a watcher gets 403, even for its own watcher. Stores a pending revision that the watcher applies after its next heartbeat. Returns 409 when `base_revision` isn't the latest revision (`details.reason: stale_revision`) or the watcher runs a version older than 1.4.0 (`details.reason: watcher_update_required`).",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: {
    params: watcherParams,
    body: body(createWatcherConfigRevisionBody),
  },
  responses: {
    201: jsonResponse("Created revision.", watcherConfigRevision),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "post",
  path: "/watchers/{watcherId}/config-revisions/from-pc",
  operationId: "createWatcherConfigRevisionFromPc",
  summary: "Save a settings change made on the instrument PC",
  description:
    "Requires scope `watchers:report`. PAT only; browser sessions are rejected. Only the watcher's own token may call it. Watcher 1.5.0 and later call it for `init` and `config edit`. Stores the settings as a pending `pc` revision, which supersedes any older pending revision, and the watcher applies it like a change saved in Data Hub. Returns 409 when `base_revision` isn't the latest revision (`details.reason: stale_revision`), and 400 when the settings are invalid or equal the change that is still waiting (`No changes`).",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: {
    params: watcherParams,
    body: body(createPcConfigRevisionBody),
  },
  responses: {
    201: jsonResponse("Created revision.", pcConfigRevisionCreated),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "get",
  path: "/watchers/{watcherId}/config-revisions/latest",
  operationId: "getLatestWatcherConfigRevision",
  summary: "Get the config revision a watcher should apply",
  description:
    "Requires scope `watchers:read`. PAT only; browser sessions are rejected. Returns the newest `pending` revision if there is one, otherwise the highest-numbered revision. A pending revision can sit below a higher `superseded` one when a change from Data Hub wins over an older offline edit on the PC. Returns 404 when the watcher has no revisions.",
  tags: ["Watchers"],
  security: bearerSecurity,
  request: { params: watcherParams },
  responses: {
    200: jsonResponse("The revision to apply.", watcherConfigRevision),
    ...errorResponses(),
  },
});
operation(
  "post",
  "/watchers/{watcherId}/config-revisions/{revision}/result",
  "reportWatcherConfigRevisionResult",
  "Report whether a config revision was applied",
  "watchers:report",
  watcherConfigRevision,
  { params: revisionParams, body: body(watcherConfigRevisionResultBody) },
  true
);

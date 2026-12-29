import { z } from "zod";
import {
  bearerSecurity,
  errorResponses,
  instrumentIdParam,
  jsonResponse,
  registry,
} from "../registry";
import {
  createInstrumentBody,
  instrumentDetail,
  instrumentListItem,
  instrumentRecord,
  patchInstrumentBody,
} from "../schemas/instruments";
import {
  localRetention,
  localRetentionPreview,
  localRetentionPreviewQuery,
  putLocalRetentionBody,
} from "../schemas/local-deletion";

const instrumentParams = z.object({ instrumentId: instrumentIdParam });

registry.registerPath({
  method: "get",
  path: "/instruments",
  operationId: "listInstruments",
  summary: "List instruments",
  description:
    "Requires scope `instruments:read`. Each instrument's `watcher` leaves out `hostname`, `os_info`, `version`, `watch_directory` and `shared_computer_with` unless the token also has `watchers:read`.",
  tags: ["Instruments"],
  security: bearerSecurity,
  responses: {
    200: jsonResponse("Instruments.", z.array(instrumentListItem)),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "post",
  path: "/instruments",
  operationId: "createInstrument",
  summary: "Create an instrument",
  description:
    "Requires scope `instruments:write`. PAT only; browser sessions are rejected.",
  tags: ["Instruments"],
  security: bearerSecurity,
  request: {
    body: { content: { "application/json": { schema: createInstrumentBody } } },
  },
  responses: {
    201: jsonResponse("Created instrument.", instrumentRecord),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "get",
  path: "/instruments/{instrumentId}",
  operationId: "getInstrument",
  summary: "Get an instrument",
  description:
    "Requires scope `instruments:read`. The `watcher` leaves out `hostname`, `os_info`, `version`, `watch_directory` and `shared_computer_with` unless the token also has `watchers:read`.",
  tags: ["Instruments"],
  security: bearerSecurity,
  request: { params: instrumentParams },
  responses: {
    200: jsonResponse("Instrument.", instrumentDetail),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "patch",
  path: "/instruments/{instrumentId}",
  operationId: "updateInstrument",
  summary: "Update an instrument",
  description:
    "Requires scope `instruments:write`. A browser session must belong to an admin. A token that registered a watcher gets 403, even for its own instrument.",
  tags: ["Instruments"],
  security: bearerSecurity,
  request: {
    params: instrumentParams,
    body: { content: { "application/json": { schema: patchInstrumentBody } } },
  },
  responses: {
    200: jsonResponse("Updated instrument.", instrumentRecord),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "put",
  path: "/instruments/{instrumentId}/local-retention",
  operationId: "setInstrumentLocalRetention",
  summary: "Set how long uploaded files stay on the instrument PC",
  description:
    "Requires a token that lists `watchers:admin` explicitly; legacy tokens with `*` or `watchers:write` get 403. Browser sessions must belong to an admin. A token that registered a watcher gets 403, even for its own instrument. Every change raises `policy_version`, starts a new dry-run count, and takes effect before the watcher deletes another file. Saving the current setting again changes nothing. `dry_run` and `delete` need watcher 1.6.0 or later: they get 409 while the instrument's active watcher is older or hasn't reported its version. `off` is always accepted, and so is any mode while the instrument has no active watcher.",
  tags: ["Instruments"],
  security: bearerSecurity,
  request: {
    params: instrumentParams,
    body: {
      content: { "application/json": { schema: putLocalRetentionBody } },
    },
  },
  responses: {
    200: jsonResponse("The saved setting.", localRetention),
    ...errorResponses(),
  },
});
registry.registerPath({
  method: "get",
  path: "/instruments/{instrumentId}/local-retention/preview",
  operationId: "previewInstrumentLocalRetention",
  summary: "Preview deleting uploaded files from the instrument PC",
  description:
    "Counts what the mode `delete` would do right away with this number of days. Nothing is changed. Takes the same callers as `PUT /instruments/{instrumentId}/local-retention`.",
  tags: ["Instruments"],
  security: bearerSecurity,
  request: { params: instrumentParams, query: localRetentionPreviewQuery },
  responses: {
    200: jsonResponse("The counts.", localRetentionPreview),
    ...errorResponses(),
  },
});

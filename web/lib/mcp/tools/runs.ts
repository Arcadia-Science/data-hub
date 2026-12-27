import type { McpServer } from "@modelcontextprotocol/server";
import { actorToken, actorUser } from "@/lib/api/actor";
import {
  cancelQueuedFilesForRun,
  reprocessRun,
} from "@/lib/api/file-reprocessing";
import {
  buildRunListQuery,
  getAttributionsByRunIds,
  getRanByFilterOptions,
  getRunFilesPage,
  lookupRunByNaturalKey,
  lookupRunUuidsByNaturalKeys,
  normalizeRunId,
  type RunAttribution,
} from "@/lib/api/instrument-runs";
import { getRunLocalCopy } from "@/lib/api/local-deletion/run-copy";
import { runNotebookToWire } from "@/lib/api/notebook-wire";
import { listNotebooksForRun } from "@/lib/api/notebooks";
import { claimRuns, unclaimRuns } from "@/lib/api/run-attributions";
import { commentToWire } from "@/lib/api/run-comment-wire";
import {
  commentDeleterFor,
  createCommentAndNotify,
  getCommentForAuthorCheck,
  getCommentForDeleteAuthorCheck,
  listCommentsForRun,
  softDeleteComment,
  updateComment,
  validateCommentBody,
} from "@/lib/api/run-comments";
import { restoreRun, softDeleteRun } from "@/lib/api/run-lifecycle";
import { pickMetadataFilterArgs } from "@/lib/api/run-metadata-filters";
import { buildRunReport, getRunFailureSummary } from "@/lib/api/run-reports";
import { requestAllRunUploads, requestRunUploads } from "@/lib/api/run-uploads";
import { parseNotebookIdParam } from "@/lib/api/validators";
import { toolRegistrationConfig } from "@/lib/mcp/catalog/register";
import {
  errorResult,
  getMcpUserId,
  requireMcpWrite,
  resolveAttributionTarget,
  structuredResult,
  toMcpFiles,
} from "@/lib/mcp/tools/helpers";
import { validateSearchRunsMetadataFilters } from "@/lib/mcp/validate-run-filters";
import { expandRunStatusFilters } from "@/lib/runs/run-status";
import {
  addRunCommentTool,
  cancelQueuedFilesTool,
  claimRunsTool,
  claimRunTool,
  deleteRunCommentTool,
  deleteRunTool,
  editRunCommentTool,
  getRunReportTool,
  getRunTool,
  listRunAttributorsTool,
  listRunCommentsTool,
  listRunFilesTool,
  reprocessRunTool,
  requestRunUploadAllTool,
  requestRunUploadTool,
  restoreRunTool,
  searchRunsTool,
  unclaimRunTool,
} from "./runs.defs";

// Sentinel for `search_runs.ranBy`: resolve to the authenticated user.
const RAN_BY_ME_SENTINEL = "me";

export function registerRunTools(server: McpServer) {
  server.registerTool(
    searchRunsTool.name,
    toolRegistrationConfig(searchRunsTool),
    async (args, ctx) => {
      const authInfo = ctx.http?.authInfo;

      let { ranBy } = args;
      if (ranBy === RAN_BY_ME_SENTINEL) {
        const userId = getMcpUserId(authInfo);
        if (!userId) {
          return errorResult(
            'ranBy="me" requires an authenticated user on this session. Use get_me to confirm identity, or pass a concrete user id.'
          );
        }
        ranBy = userId;
      }

      const metadataFilters = pickMetadataFilterArgs(args);
      const singleInstrumentId =
        typeof args.instrumentId === "string" ? args.instrumentId : undefined;
      if (singleInstrumentId) {
        const filterError = await validateSearchRunsMetadataFilters(
          singleInstrumentId,
          metadataFilters
        );
        if (filterError) {
          return errorResult(filterError);
        }
      }

      const result = await buildRunListQuery({
        instrumentId: args.instrumentId,
        source: args.source,
        search: args.search,
        dateFrom: args.dateFrom,
        dateTo: args.dateTo,
        sort: args.sort,
        order: args.order,
        page: args.page ?? 1,
        perPage: args.perPage ?? 20,
        includeDeleted: args.includeDeleted ?? false,
        ...metadataFilters,
        ranBy,
        hasNotebook: args.hasLabNotebook,
        ...parseNotebookIdParam(args.labNotebookId ?? null),
        statuses: args.status ? expandRunStatusFilters(args.status) : undefined,
      });
      return structuredResult(result);
    }
  );

  server.registerTool(
    getRunTool.name,
    toolRegistrationConfig(getRunTool),
    async ({ instrumentId, runId, include }) => {
      const run = await lookupRunByNaturalKey(instrumentId, runId);
      if (!run) {
        return errorResult(
          `Run '${runId}' not found for instrument '${instrumentId}'.`
        );
      }

      const extras = new Set(include ?? []);
      const { deletedBy: deleter, ...runFields } = run;
      const payload: Record<string, unknown> = {
        ...runFields,
        deletedBy: actorUser(deleter)?.userId ?? null,
        deletedByUser: actorUser(deleter),
        deletedByToken: actorToken(deleter),
      };

      const tasks: Promise<void>[] = [
        listNotebooksForRun(run.id).then((notebooks) => {
          payload.labNotebooks = notebooks.map(runNotebookToWire);
        }),
        getRunLocalCopy(run).then((localCopy) => {
          payload.localCopy = localCopy;
        }),
      ];
      if (extras.has("files")) {
        tasks.push(
          getRunFilesPage(run.id, { page: 1, perPage: 50 }).then(
            async ({ data, pagination }) => {
              payload.files = await toMcpFiles(data);
              payload.filesPagination = pagination;
            }
          )
        );
      }
      if (extras.has("comments")) {
        tasks.push(
          listCommentsForRun(run.id).then((comments) => {
            payload.comments = comments.map(commentToWire);
          })
        );
      }
      if (extras.has("failure_summary")) {
        tasks.push(
          getRunFailureSummary(run.id).then((failureSummary) => {
            payload.failureSummary = failureSummary;
          })
        );
      }
      await Promise.all(tasks);

      return structuredResult(payload);
    }
  );

  server.registerTool(
    getRunReportTool.name,
    toolRegistrationConfig(getRunReportTool),
    async ({ instrumentId, runId }) => {
      const result = await buildRunReport(instrumentId, runId);
      if (!result.ok) {
        return errorResult(result.message);
      }
      const { ok: _, ...payload } = result;
      return structuredResult(payload);
    }
  );

  server.registerTool(
    listRunFilesTool.name,
    toolRegistrationConfig(listRunFilesTool),
    async ({ instrumentId, runId, status, includeDeleted, page, perPage }) => {
      const run = await lookupRunByNaturalKey(instrumentId, runId);
      if (!run) {
        return errorResult(
          `Run '${runId}' not found for instrument '${instrumentId}'.`
        );
      }
      const { data, pagination } = await getRunFilesPage(run.id, {
        page: page ?? 1,
        perPage: perPage ?? 50,
        includeDeleted: includeDeleted ?? false,
        ...(status ? { statuses: status } : {}),
      });
      return structuredResult({ data: await toMcpFiles(data), pagination });
    }
  );

  server.registerTool(
    claimRunTool.name,
    toolRegistrationConfig(claimRunTool),
    async ({ instrumentId, runId }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const resolved = await resolveAttributionTarget(
        authInfo,
        instrumentId,
        runId
      );
      if (!resolved.ok) {
        return resolved.error;
      }

      await claimRuns([resolved.runUuid], resolved.userId);

      const byRun = await getAttributionsByRunIds([resolved.runUuid]);
      return structuredResult({
        instrumentId,
        runId: resolved.runId,
        attributions: byRun.get(resolved.runUuid) ?? [],
      });
    }
  );

  server.registerTool(
    claimRunsTool.name,
    toolRegistrationConfig(claimRunsTool),
    async ({ instrumentId, runIds }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const userId = getMcpUserId(authInfo);
      if (!userId) {
        return errorResult("Authenticated user not available on this session.");
      }

      // The lookup trims each ID, and its map is keyed by the stored IDs. A
      // missing ID is reported as the caller sent it, so the caller can match
      // it to its input. Two spellings of one run claim that run once.
      const sentRunIds = [...new Set(runIds)];
      const found = await lookupRunUuidsByNaturalKeys(instrumentId, sentRunIds);
      const notFound = sentRunIds.filter(
        (sent) => !found.has(normalizeRunId(sent))
      );
      const resolved = [...new Set(sentRunIds.map(normalizeRunId))].flatMap(
        (runId) => {
          const runUuid = found.get(runId);
          return runUuid ? [{ runId, runUuid }] : [];
        }
      );

      const claimed: Array<{ runId: string; attributions: RunAttribution[] }> =
        [];
      if (resolved.length > 0) {
        await claimRuns(
          resolved.map(({ runUuid }) => runUuid),
          userId
        );

        const byRun = await getAttributionsByRunIds(
          resolved.map(({ runUuid }) => runUuid)
        );
        for (const { runId, runUuid } of resolved) {
          claimed.push({
            runId,
            attributions: byRun.get(runUuid) ?? [],
          });
        }
      }

      return structuredResult({ instrumentId, claimed, notFound });
    }
  );

  server.registerTool(
    unclaimRunTool.name,
    toolRegistrationConfig(unclaimRunTool),
    async ({ instrumentId, runId }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const resolved = await resolveAttributionTarget(
        authInfo,
        instrumentId,
        runId
      );
      if (!resolved.ok) {
        return resolved.error;
      }

      await unclaimRuns([resolved.runUuid], resolved.userId);

      const byRun = await getAttributionsByRunIds([resolved.runUuid]);
      return structuredResult({
        instrumentId,
        runId: resolved.runId,
        attributions: byRun.get(resolved.runUuid) ?? [],
      });
    }
  );

  server.registerTool(
    listRunAttributorsTool.name,
    toolRegistrationConfig(listRunAttributorsTool),
    async ({ instrumentId }) => {
      const attributors = await getRanByFilterOptions(instrumentId);
      return structuredResult({ attributors });
    }
  );

  server.registerTool(
    listRunCommentsTool.name,
    toolRegistrationConfig(listRunCommentsTool),
    async ({ instrumentId, runId }) => {
      const run = await lookupRunByNaturalKey(instrumentId, runId);
      if (!run) {
        return errorResult(
          `Run '${runId}' not found for instrument '${instrumentId}'.`
        );
      }
      const comments = await listCommentsForRun(run.id);
      return structuredResult({ comments: comments.map(commentToWire) });
    }
  );

  server.registerTool(
    addRunCommentTool.name,
    toolRegistrationConfig(addRunCommentTool),
    async ({ instrumentId, runId, body }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const userId = getMcpUserId(authInfo);
      if (!userId) {
        return errorResult("Authenticated user not available on this session.");
      }
      const validated = validateCommentBody(body);
      if (!validated.ok) {
        return errorResult(validated.message);
      }
      const run = await lookupRunByNaturalKey(instrumentId, runId);
      if (!run) {
        return errorResult(
          `Run '${runId}' not found for instrument '${instrumentId}'.`
        );
      }
      if (run.deletedAt) {
        return errorResult("Cannot comment on a soft-deleted run.");
      }

      // MCP has no request URL; use the canonical production host so Slack
      // deep links aren't pinned to a per-deployment VERCEL_URL hostname.
      const origin = process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : undefined;

      const comment = await createCommentAndNotify({
        runInternalId: run.id,
        actor: { kind: "user", userId },
        body: validated.body,
        instrumentId,
        instrumentDisplayName: run.instrumentDisplayName,
        runDisplayId: run.runId,
        origin,
      });

      return structuredResult(commentToWire(comment));
    }
  );

  server.registerTool(
    editRunCommentTool.name,
    toolRegistrationConfig(editRunCommentTool),
    async ({ commentId, body }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const userId = getMcpUserId(authInfo);
      if (!userId) {
        return errorResult("Authenticated user not available on this session.");
      }
      const validated = validateCommentBody(body);
      if (!validated.ok) {
        return errorResult(validated.message);
      }

      const existing = await getCommentForAuthorCheck(commentId);
      if (!existing) {
        return errorResult(`Comment '${commentId}' not found.`);
      }
      if (existing.userId !== userId) {
        return errorResult("You can only edit your own comments.");
      }

      const updated = await updateComment({
        commentId,
        actor: { kind: "user", userId },
        body: validated.body,
      });
      if (!updated) {
        return errorResult(`Comment '${commentId}' not found.`);
      }
      return structuredResult(commentToWire(updated));
    }
  );

  server.registerTool(
    deleteRunCommentTool.name,
    toolRegistrationConfig(deleteRunCommentTool),
    async ({ commentId }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const userId = getMcpUserId(authInfo);
      if (!userId) {
        return errorResult("Authenticated user not available on this session.");
      }

      // Look up including soft-deleted rows so a repeat delete stays
      // idempotent: `softDeleteComment` no-ops when already deleted and we
      // still report success rather than a spurious "not found".
      const existing = await getCommentForDeleteAuthorCheck(commentId);
      if (!existing) {
        return errorResult(`Comment '${commentId}' not found.`);
      }
      // Same rule as REST, which answers before any permission check. An
      // already-deleted comment is left alone so the repeat call still works.
      if (!existing.deletedAt && existing.runDeletedAt) {
        return errorResult("Cannot modify comments on a soft-deleted run.");
      }
      const deleter = await commentDeleterFor(existing, {
        kind: "user",
        userId,
      });
      if (!deleter) {
        return errorResult("You can only delete your own comments.");
      }

      await softDeleteComment(commentId, deleter);
      return structuredResult({ id: commentId, deleted: true });
    }
  );

  server.registerTool(
    reprocessRunTool.name,
    toolRegistrationConfig(reprocessRunTool),
    async ({ instrumentId, runId }, ctx) => {
      const writeError = requireMcpWrite(ctx.http?.authInfo);
      if (writeError) {
        return writeError;
      }
      const result = await reprocessRun(instrumentId, runId);
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        filesQueued: result.filesQueued,
        filesFailed: result.filesFailed,
      });
    }
  );

  server.registerTool(
    cancelQueuedFilesTool.name,
    toolRegistrationConfig(cancelQueuedFilesTool),
    async ({ instrumentId, runId }, ctx) => {
      const writeError = requireMcpWrite(ctx.http?.authInfo);
      if (writeError) {
        return writeError;
      }
      const result = await cancelQueuedFilesForRun(instrumentId, runId);
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        filesCancelled: result.filesCancelled,
      });
    }
  );

  server.registerTool(
    deleteRunTool.name,
    toolRegistrationConfig(deleteRunTool),
    async ({ instrumentId, runId }, ctx) => {
      const authInfo = ctx.http?.authInfo;
      const writeError = requireMcpWrite(authInfo);
      if (writeError) {
        return writeError;
      }
      const userId = getMcpUserId(authInfo);
      const result = await softDeleteRun({
        instrumentId,
        runId,
        actor: userId ? { kind: "user", userId } : null,
      });
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        deletedAt: result.deletedAt,
        deletedBy: result.deletedBy ?? null,
        deletedByToken: result.deletedByToken ?? null,
        alreadyApplied: result.alreadyApplied,
      });
    }
  );

  server.registerTool(
    restoreRunTool.name,
    toolRegistrationConfig(restoreRunTool),
    async ({ instrumentId, runId }, ctx) => {
      const writeError = requireMcpWrite(ctx.http?.authInfo);
      if (writeError) {
        return writeError;
      }
      const result = await restoreRun(instrumentId, runId);
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        deletedAt: result.deletedAt,
        alreadyApplied: result.alreadyApplied,
      });
    }
  );

  server.registerTool(
    requestRunUploadTool.name,
    toolRegistrationConfig(requestRunUploadTool),
    async ({ instrumentId, runId, fileIds }, ctx) => {
      const writeError = requireMcpWrite(ctx.http?.authInfo);
      if (writeError) {
        return writeError;
      }
      const result = await requestRunUploads({
        instrumentId,
        runId,
        fileIds,
        requestedBy: getMcpUserId(ctx.http?.authInfo) ?? null,
      });
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        filesQueued: result.filesQueued,
        files: result.files ?? [],
      });
    }
  );

  server.registerTool(
    requestRunUploadAllTool.name,
    toolRegistrationConfig(requestRunUploadAllTool),
    async ({ instrumentId, runId }, ctx) => {
      const writeError = requireMcpWrite(ctx.http?.authInfo);
      if (writeError) {
        return writeError;
      }
      const result = await requestAllRunUploads(
        instrumentId,
        runId,
        getMcpUserId(ctx.http?.authInfo) ?? null
      );
      if (!result.ok) {
        return errorResult(result.message);
      }
      return structuredResult({
        instrumentId: result.instrumentId,
        runId: result.runId,
        filesQueued: result.filesQueued,
      });
    }
  );
}

import { and, eq, isNull } from "drizzle-orm";
import { after, type NextRequest } from "next/server";
import { authorize, authorizeToken } from "@/lib/api/auth";
import {
  apiError,
  NOT_FOUND,
  runDeletedError,
  VALIDATION_ERROR,
} from "@/lib/api/errors";
import {
  buildRunListQuery,
  foldEarlierAcquiredAt,
  parseAcquiredAt,
} from "@/lib/api/instrument-runs";
import { notifyRunCreated } from "@/lib/api/notifications";
import { createRunBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { recordDetectedFiles } from "@/lib/api/run-file-identity";
import { parseRunMetadataFilters } from "@/lib/api/run-metadata-filters";
import {
  parseHasNotebookParam,
  parseIntParam,
  parseNotebookIdParam,
  parseRunStatusParam,
} from "@/lib/api/validators";
import { watcherClientFrom } from "@/lib/api/watcher-compat";
import { enforceWatcherTokenInstrument } from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { instrumentRuns, instruments, watchers } from "@/lib/db/schema";
import { sendSlackMessage } from "@/lib/slack";
import { escapeMrkdwn } from "@/lib/slack/mrkdwn";

interface RouteContext {
  params: Promise<{ instrumentId: string }>;
}

// ---------------------------------------------------------------------------
// POST /api/v1/instruments/:instrumentId/runs
//
// Idempotent run creation. Two callers use different payloads:
//   - Lambda: { run_id, source: "lambda" }
//   - Watcher: { run_id, source: "watcher", watcher_id, detected_files[] }
// If the run already exists (same instrument_id + run_id), returns 200 with
// the existing record instead of 201. This handles the race where a Lambda
// auto-creates a run that was already reported by the watcher. A report of a
// deleted run that carries files, an acquired_at, or the watcher's source gets
// 409 and changes nothing. The Lambda's { run_id, source } call still gets 200.
//
// PAT-only: the dashboard never creates runs. Session `*` would let any
// member insert fake runs (and fire Slack / in-app notifications). A token
// that registered a watcher may create runs only on its own instrument.
// ---------------------------------------------------------------------------

export const POST = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorizeToken(request, "runs:create");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId } = await params;
    const denied = await enforceWatcherTokenInstrument(
      authResult,
      instrumentId
    );
    if (denied) {
      return denied;
    }

    const [instrument] = await db
      .select({ id: instruments.id, displayName: instruments.displayName })
      .from(instruments)
      .where(eq(instruments.id, instrumentId))
      .limit(1);

    if (!instrument) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    const body = await readJsonBody(request, createRunBody);
    if (body instanceof Response) {
      return body;
    }
    const runId = body.run_id;
    const source = body.source;

    const watcherId = body.watcher_id ?? null;

    // Parse the watcher-supplied acquired_at, falling back to the floor of
    // any detected_files[].file_created_at when omitted. This is defense-in-
    // depth: older watchers or future callers that send only file timestamps
    // still get a meaningful run-level acquisition timestamp on insert.
    const incomingAcquiredAt = parseAcquiredAt(body);

    // Validate watcher_id references an active watcher for this instrument.
    if (watcherId) {
      const [watcher] = await db
        .select({ id: watchers.id })
        .from(watchers)
        .where(
          and(
            eq(watchers.id, watcherId),
            eq(watchers.instrumentId, instrumentId),
            isNull(watchers.deletedAt)
          )
        )
        .limit(1);

      if (!watcher) {
        return apiError(
          400,
          VALIDATION_ERROR,
          `Watcher '${watcherId}' not found or not active for this instrument`
        );
      }
    }

    // Upsert: attempt insert, do nothing on conflict. Then select the row
    // regardless of whether it was just created or already existed.
    const [inserted] = await db
      .insert(instrumentRuns)
      .values({
        instrumentId,
        runId,
        source,
        watcherId,
        acquiredAt: incomingAcquiredAt,
      })
      .onConflictDoNothing({
        target: [instrumentRuns.instrumentId, instrumentRuns.runId],
      })
      .returning({ id: instrumentRuns.id });

    const isNew = !!inserted;

    // If onConflictDoNothing fired, `inserted` is undefined — fetch the
    // existing row by the natural key. When the watcher POST races a
    // lambda-created row, fold the watcher's acquired_at into the existing
    // row so it can only ever move earlier.
    const [run] = isNew
      ? await db
          .select()
          .from(instrumentRuns)
          .where(eq(instrumentRuns.id, inserted.id))
          .limit(1)
      : await db
          .select()
          .from(instrumentRuns)
          .where(
            and(
              eq(instrumentRuns.instrumentId, instrumentId),
              eq(instrumentRuns.runId, runId)
            )
          )
          .limit(1);

    // Refuse before anything is written, so a report of a deleted run attaches
    // no files and doesn't move the run's acquired_at. The Lambda only needs the
    // run's ID, so a body with nothing but { run_id, source: "lambda" } still
    // gets the run back. `source` alone can't be trusted to tell the two apart.
    if (
      !isNew &&
      run.deletedAt &&
      (source === "watcher" ||
        (body.detected_files?.length ?? 0) > 0 ||
        body.acquired_at !== undefined)
    ) {
      return runDeletedError(
        "This run was deleted on Data Hub. Restore it to add files."
      );
    }

    if (!isNew && incomingAcquiredAt) {
      await foldEarlierAcquiredAt(run.id, incomingAcquiredAt);
    }

    // 1.1.0 watchers get a second row when the same name arrives from
    // another folder. Older watchers skip a name the run already has.
    await recordDetectedFiles(
      db,
      run.id,
      body.detected_files ?? [],
      watcherClientFrom(request).supports("renameDuplicateFilenames")
    );

    // Send Slack channel notification and fan out per-user notifications.
    if (isNew) {
      after(async () => {
        const origin = new URL(request.url).origin;
        await sendSlackMessage(
          `*${escapeMrkdwn(instrument.displayName)}*\n` +
            `New instrument run reported: \`${escapeMrkdwn(runId)}\`.\n` +
            `<${origin}/instruments/${encodeURIComponent(instrumentId)}/runs/${encodeURIComponent(runId)}|View in Data Hub>`
        );

        await notifyRunCreated({
          runInternalId: run.id,
          instrumentId,
          instrumentDisplayName: instrument.displayName,
          runDisplayId: runId,
          origin,
        });
      });
    }

    // `metadata` lets a processor that writes run metadata once, such as Hina
    // Microscope, see that an earlier file already wrote it.
    return Response.json(
      {
        id: run.id,
        instrument_id: run.instrumentId,
        run_id: run.runId,
        source: run.source,
        metadata: run.metadata,
      },
      { status: isNew ? 201 : 200 }
    );
  }
);

// ---------------------------------------------------------------------------
// GET /api/v1/instruments/:instrumentId/runs
//
// Paginated list with file count aggregation. Delegates to the shared
// buildRunListQuery helper so the cross-instrument endpoint can reuse it.
// ---------------------------------------------------------------------------

export const GET = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorize(request, "runs:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId } = await params;

    const [instrument] = await db
      .select({ id: instruments.id })
      .from(instruments)
      .where(eq(instruments.id, instrumentId))
      .limit(1);

    if (!instrument) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    const { searchParams } = request.nextUrl;

    const result = await buildRunListQuery({
      instrumentId,
      source: searchParams.get("source") ?? undefined,
      search: searchParams.get("search") ?? undefined,
      sort: searchParams.get("sort") ?? undefined,
      order: searchParams.get("order") ?? undefined,
      dateFrom: searchParams.get("date_from") ?? undefined,
      dateTo: searchParams.get("date_to") ?? undefined,
      page: parseIntParam(searchParams.get("page"), {
        default: 1,
        min: 1,
      }),
      perPage: parseIntParam(searchParams.get("per_page"), {
        default: 10,
        min: 1,
        max: 100,
      }),
      includeDeleted: searchParams.get("include_deleted") === "true",
      ranBy: searchParams.get("ran_by") ?? undefined,
      hasNotebook: parseHasNotebookParam(searchParams.get("has_lab_notebook")),
      ...parseNotebookIdParam(searchParams.get("lab_notebook_id")),
      statuses: parseRunStatusParam(searchParams),
      ...parseRunMetadataFilters(searchParams),
    });

    return Response.json(result);
  }
);

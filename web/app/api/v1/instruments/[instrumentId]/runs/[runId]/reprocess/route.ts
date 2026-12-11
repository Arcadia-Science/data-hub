import type { NextRequest } from "next/server";
import { surfaceEvent, trackEvent } from "@/lib/analytics/track";
import { authorize } from "@/lib/api/auth";
import { apiErrorFromResult } from "@/lib/api/errors";
import { reprocessRun } from "@/lib/api/file-reprocessing";
import { withApiRoute } from "@/lib/api/route-handler";
import { readRunIdParam } from "@/lib/api/run-id-param";
import { enforceWatcherTokenInstrument } from "@/lib/api/watchers";

interface RouteContext {
  params: Promise<{ instrumentId: string; runId: string }>;
}

// ---------------------------------------------------------------------------
// POST /api/v1/instruments/:instrumentId/runs/:runId/reprocess
//
// Run-level convenience endpoint that queues every `uploaded`, `completed`,
// `failed`, or stalled `processing` raw file on the run for reprocessing.
// Each file starts as soon as a processing slot is free, and a file that does
// not start right away waits as `queued`. Processed artifacts are skipped. So
// are raw files the instrument type's processor does not read, such as the
// CSVs of a TapeStation run: they are left as they are and counted in neither
// `files_queued` nor `files_failed`. Used by the runs list row/bulk actions.
// ---------------------------------------------------------------------------

export const POST = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorize(request, "runs:reprocess");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId, runId: runIdParam } = await params;
    const denied = await enforceWatcherTokenInstrument(
      authResult,
      instrumentId
    );
    if (denied) {
      return denied;
    }
    const runId = readRunIdParam(request.headers, runIdParam);
    const result = await reprocessRun(instrumentId, runId);

    if (!result.ok) {
      return apiErrorFromResult(result);
    }

    trackEvent("run_reprocessed", {
      ...surfaceEvent(authResult),
    });

    return Response.json({
      instrument_id: result.instrumentId,
      run_id: result.runId,
      files_queued: result.filesQueued,
      files_failed: result.filesFailed,
    });
  }
);

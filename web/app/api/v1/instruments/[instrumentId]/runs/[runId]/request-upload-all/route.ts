import type { NextRequest } from "next/server";
import { authorize } from "@/lib/api/auth";
import { apiErrorFromResult } from "@/lib/api/errors";
import { withApiRoute } from "@/lib/api/route-handler";
import { readRunIdParam } from "@/lib/api/run-id-param";
import { requestAllRunUploads, uploadRequesterId } from "@/lib/api/run-uploads";
import { enforceWatcherTokenInstrument } from "@/lib/api/watchers";

interface RouteContext {
  params: Promise<{ instrumentId: string; runId: string }>;
}

// ---------------------------------------------------------------------------
// POST /api/v1/instruments/:instrumentId/runs/:runId/request-upload-all
//
// Run-level convenience endpoint that transitions every `detected` and
// `upload_failed` file on the run to `upload_requested`. Used by the runs list
// row/bulk actions.
// ---------------------------------------------------------------------------

export const POST = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorize(request, "runs:upload");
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
    const result = await requestAllRunUploads(
      instrumentId,
      runId,
      await uploadRequesterId(authResult)
    );

    if (!result.ok) {
      return apiErrorFromResult(result);
    }

    return Response.json({
      instrument_id: result.instrumentId,
      run_id: result.runId,
      files_queued: result.filesQueued,
    });
  }
);

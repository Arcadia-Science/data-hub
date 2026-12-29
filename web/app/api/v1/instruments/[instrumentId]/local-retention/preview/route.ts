import type { NextRequest } from "next/server";
import {
  authorize,
  requireAdminForSession,
  requireExplicitTokenScope,
} from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { previewRetention } from "@/lib/api/local-deletion/preview";
import { localRetentionPreviewQuery } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { refuseWatcherTokenAdmin } from "@/lib/api/watchers";

// What the mode `delete` would do right away with `?days=N`. Shown before an
// admin changes the setting, so it takes the same callers as the change.
export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ instrumentId: string }> }
  ) => {
    const authResult = await authorize(request, "watchers:admin");
    if (authResult instanceof Response) {
      return authResult;
    }
    const adminGate =
      (await requireAdminForSession(authResult)) ??
      requireExplicitTokenScope(authResult, "watchers:admin") ??
      (await refuseWatcherTokenAdmin(
        authResult,
        "A watcher's token can't preview the delete-from-PC setting"
      ));
    if (adminGate) {
      return adminGate;
    }

    const { instrumentId } = await params;
    const query = localRetentionPreviewQuery.safeParse({
      days: request.nextUrl.searchParams.get("days"),
    });
    if (!query.success) {
      return apiError(
        400,
        VALIDATION_ERROR,
        "days must be a whole number from 1 to 365"
      );
    }

    const { days } = query.data;
    const preview = await previewRetention(instrumentId, days);
    if (!preview) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    return Response.json({
      days,
      watch_directory: preview.watchDirectory,
      runs_due: preview.runsDue,
      files_due: preview.filesDue,
      bytes_due: preview.bytesDue,
      files_not_uploaded: preview.filesNotUploaded,
      files_folder_unknown: preview.filesFolderUnknown,
      files_folder_changed: preview.filesFolderChanged,
    });
  }
);

import type { NextRequest } from "next/server";
import { authorizeToken } from "@/lib/api/auth";
import { apiError, VALIDATION_ERROR } from "@/lib/api/errors";
import {
  cancelMultipartUpload,
  loadMultipartFile,
} from "@/lib/api/multipart-upload";
import { multipartAbortBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import { enforceWatcherTokenFile } from "@/lib/api/watchers";

interface RouteContext {
  params: Promise<{ fileId: string }>;
}

export const DELETE = withApiRoute(
  async (request: NextRequest, { params }: RouteContext) => {
    const authResult = await authorizeToken(request, "runs:upload");
    if (authResult instanceof Response) {
      return authResult;
    }

    const fileId = Number.parseInt((await params).fileId, 10);
    if (Number.isNaN(fileId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid file ID");
    }

    const body = await readJsonBody(request, multipartAbortBody);
    if (body instanceof Response) {
      return body;
    }

    const denied = await enforceWatcherTokenFile(authResult, fileId);
    if (denied) {
      return denied;
    }

    // A watcher whose run was deleted mid-upload cancels the upload it started,
    // so the parts do not stay in S3 until the bucket's lifecycle rule runs.
    const file = await loadMultipartFile(fileId, { allowDeletedRun: true });
    if (file instanceof Response) {
      return file;
    }

    return await cancelMultipartUpload(file, body.upload_id);
  }
);

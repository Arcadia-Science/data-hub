import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/api/auth";
import { apiError, INTERNAL_ERROR, VALIDATION_ERROR } from "@/lib/api/errors";
import { withApiRoute } from "@/lib/api/route-handler";
import { IntegrationSecretsKeyError } from "@/lib/crypto/integration-secrets";
import { lastUpdatedResponse } from "@/lib/integrations/last-updated";
import {
  getSlackChannelConfigForAdmin,
  upsertSlackChannelWebhookUrl,
} from "@/lib/slack/channel-config";
import { slackChannelWebhookPutBodySchema } from "@/lib/slack/webhook-url";

// Admin-only read/write of the singleton `slack_channel_config` row,
// edited in the "Channel posts" section on `/settings/integrations/slack`.
// The webhook URL is never returned on GET — only a `configured` flag.

interface SlackChannelResponse {
  configured: boolean;
  updated_at: string | null;
  updated_by: {
    id: string;
    name: string | null;
    email: string | null;
  } | null;
}

async function readCurrent(): Promise<SlackChannelResponse> {
  const config = await getSlackChannelConfigForAdmin();

  return {
    configured: config.configured,
    ...lastUpdatedResponse(config.lastUpdated),
  };
}

export const GET = withApiRoute(async () => {
  const authResult = await requireAdmin();
  if (authResult instanceof Response) {
    return authResult;
  }

  return Response.json(await readCurrent());
});

export const PUT = withApiRoute(async (request: NextRequest) => {
  const authResult = await requireAdmin();
  if (authResult instanceof Response) {
    return authResult;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiError(400, VALIDATION_ERROR, "Invalid JSON body");
  }

  const parsed = slackChannelWebhookPutBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(400, VALIDATION_ERROR, "Invalid request body", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
        message: issue.message,
      })),
    });
  }

  try {
    await upsertSlackChannelWebhookUrl(
      parsed.data.webhook_url,
      authResult.userId
    );
  } catch (err) {
    if (err instanceof IntegrationSecretsKeyError) {
      return apiError(500, INTERNAL_ERROR, err.message);
    }
    throw err;
  }

  return Response.json(await readCurrent());
});

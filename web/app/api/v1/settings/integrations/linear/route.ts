import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Admin-only Linear app settings, owned by the feedback package.
const handlers = createFeedbackHandlers(feedback).linearSettings;

export const DELETE = withApiRoute(handlers.DELETE);
export const GET = withApiRoute(handlers.GET);
export const PUT = withApiRoute(handlers.PUT);

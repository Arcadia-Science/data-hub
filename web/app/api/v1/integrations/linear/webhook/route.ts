import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Linear posts here when an issue changes. The feedback package checks the
// signature, then tells the reporter through `onReportClosed` in `lib/feedback`.
const handlers = createFeedbackHandlers(feedback).linearWebhook;

export const POST = withApiRoute(handlers.POST);

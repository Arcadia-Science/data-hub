import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Checks the Linear credentials before saving them. Owned by the feedback package.
const handlers = createFeedbackHandlers(feedback).linearConnect;

export const POST = withApiRoute(handlers.POST);

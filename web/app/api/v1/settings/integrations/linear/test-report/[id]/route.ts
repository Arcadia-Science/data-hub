import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// How far the setup wizard's test report has got.
const handlers = createFeedbackHandlers(feedback).linearTestReportStatus;

export const GET = withApiRoute(handlers.GET);

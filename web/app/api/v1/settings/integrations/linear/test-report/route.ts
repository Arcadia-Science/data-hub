import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Files the setup wizard's test report.
const handlers = createFeedbackHandlers(feedback).linearTestReport;

export const POST = withApiRoute(handlers.POST);

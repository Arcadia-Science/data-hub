import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Lists the Linear teams, projects, and labels the setup wizard offers.
const handlers = createFeedbackHandlers(feedback).linearOptions;

export const GET = withApiRoute(handlers.GET);

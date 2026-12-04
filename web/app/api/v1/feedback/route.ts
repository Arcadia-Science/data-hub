import { createFeedbackHandlers } from "@arcadiascience/app-feedback-toolkit/next";
import { withApiRoute } from "@/lib/api/route-handler";
import { feedback } from "@/lib/feedback";

// Sending and listing reports. `getViewer` in `lib/feedback` decides who can
// call these.
const handlers = createFeedbackHandlers(feedback).feedback;

export const GET = withApiRoute(handlers.GET);
export const POST = withApiRoute(handlers.POST);

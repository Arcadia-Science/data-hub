// The browser's calls to Data Hub's feedback routes. Safe to import in a client
// component, unlike `lib/feedback.ts`, which needs the database.

import { createFeedbackClient } from "@arcadiascience/app-feedback-toolkit/client";

export const feedbackClient = createFeedbackClient({
  feedbackUrl: "/api/v1/feedback",
  linearUrl: "/api/v1/settings/integrations/linear",
});

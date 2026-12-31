"use client";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";

export function FeedbackMenuItem() {
  const feedback = useFeedback();
  return (
    <DropdownMenuItem
      onFocus={feedback.preload}
      onPointerEnter={feedback.preload}
      onSelect={feedback.open}
    >
      Feedback
    </DropdownMenuItem>
  );
}

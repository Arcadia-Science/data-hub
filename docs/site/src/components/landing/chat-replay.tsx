"use client";

import { CircleCheck, CircleX } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { watchOnScreen } from "./autoplay";
import { whileMotionAllowed } from "./motion-setting";

// Made-up run IDs, in the form that the plate readers' runs have. Both start
// with the same date, because the question is about one day.
const FOUND_RUNS = [
  {
    id: "260716_OD600_BBB",
    icon: CircleCheck,
    status: "Completed",
    color: "text-green-700",
  },
  {
    id: "260716_OD600_CCC",
    icon: CircleX,
    status: "Failed",
    color: "text-red-700",
  },
];

const ANSWER =
  "One is done. The other failed to process, but its raw file is safe.";

// Each word with its place in the text, because a word can come up twice.
const ANSWER_WORDS = Array.from(ANSWER.matchAll(/\S+/g), (match) => ({
  start: match.index,
  word: match[0],
}));

// The parts of the reply: the tool call, the runs that it finds, and then the
// answer word by word.
const TOOL_CALL = 1;
const RESULT = 2;
const ALL_PARTS = RESULT + ANSWER_WORDS.length;

/** Milliseconds from the part before to this one. */
function timeBefore(part: number) {
  switch (part) {
    case TOOL_CALL:
      return 700;
    case RESULT:
      return 1000;
    // The first word waits until the runs are in place.
    case RESULT + 1:
      return 700;
    default:
      return 85;
  }
}

/**
 * A short chat with an assistant, whose reply streams in each time the chat
 * comes on screen. Without motion the whole chat is there from the start.
 */
export function ChatReplay() {
  const answer = useRef<HTMLParagraphElement>(null);
  const [written, setWritten] = useState(ALL_PARTS);

  useLayoutEffect(() => {
    const element = answer.current;
    if (!element) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;

    const writeFrom = (parts: number) => {
      setWritten(parts);
      if (parts < ALL_PARTS) {
        timer = setTimeout(() => writeFrom(parts + 1), timeBefore(parts + 1));
      }
    };

    return whileMotionAllowed(
      () => {
        setWritten(0);
        // The answer is the lowest part, so the rest is on screen by then.
        const stopWatching = watchOnScreen(element, (isOnScreen) => {
          clearTimeout(timer);
          if (isOnScreen) {
            writeFrom(0);
          } else {
            setWritten(0);
          }
        });
        return () => {
          stopWatching();
          clearTimeout(timer);
        };
      },
      () => setWritten(ALL_PARTS)
    );
  }, []);

  return (
    <div className="min-[861px]:max-[1064px]:absolute min-[861px]:max-[1064px]:inset-0 flex flex-col min-[861px]:max-[1064px]:justify-center gap-3 pb-5.5 min-[861px]:max-[1064px]:pb-[30px] text-[15.5px] text-landing-ink leading-[1.45]">
      <p className="max-w-[280px] self-end rounded-[18px] rounded-br-[4px] bg-landing-ink px-[17px] py-3.5 text-white">
        Check on my runs from yesterday.
      </p>
      {/* Parts that aren't written yet take up room, so nothing moves. They are
          hidden until React has started, because it writes them again. The box
          is cut off below the tool call until the runs are found. */}
      <div
        className={cn(
          "w-full max-w-[340px] bg-white in-data-[motion=waiting]:opacity-0 px-3.5 font-mono text-[13px] transition-[opacity,clip-path] duration-400 ease-landing",
          written < TOOL_CALL && "opacity-0",
          written < RESULT
            ? "[clip-path:inset(0_0_calc(100%_-_38px)_0_round_12px)]"
            : "[clip-path:inset(0_0_0_0_round_12px)]"
        )}
      >
        <div
          className={cn(
            "flex h-[38px] items-center",
            written === TOOL_CALL && "animate-pulse"
          )}
        >
          search_runs
        </div>
        {FOUND_RUNS.map(({ color, icon: Icon, id, status }) => (
          <div
            className="flex h-9 items-center justify-between border-landing-ink/12 border-t"
            key={id}
          >
            {id}
            <span className={cn("flex items-center gap-1.5 font-sans", color)}>
              <Icon className="size-4" />
              {/* On the narrowest phones there is only room for the icon. */}
              <span className="max-[360px]:hidden">{status}</span>
            </span>
          </div>
        ))}
      </div>
      <p
        className="max-w-[340px] in-data-[motion=waiting]:opacity-0"
        ref={answer}
      >
        {ANSWER_WORDS.map(({ start, word }, index) => (
          <span
            className={cn(
              "transition-opacity duration-200",
              RESULT + index >= written && "opacity-0"
            )}
            key={start}
          >
            {word}{" "}
          </span>
        ))}
      </p>
    </div>
  );
}

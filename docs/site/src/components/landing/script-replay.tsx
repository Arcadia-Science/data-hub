"use client";

import { useLayoutEffect, useRef, useState } from "react";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockHeader,
} from "@/components/ui/code";
import { cn } from "@/lib/cn";
import { watchOnScreen } from "./autoplay";
import { whileMotionAllowed } from "./motion-setting";
import { kineticRun } from "./runs";
import { Scene } from "./scene";

const SCRIPT = `import time
from urllib.parse import quote

import requests

API = "https://datahub.example.com/api/v1"

session = requests.Session()
session.headers["Authorization"] = "Bearer dhub_your_token_here"
session.headers["Accept"] = "application/json"


def get(path, **params):
    response = session.get(API + path, params=params)
    response.raise_for_status()
    return response.json()


# Find the newest run whose files have all been processed.
runs = get("/instrument-runs", status="completed", per_page=1)
run = runs["data"][0]
run_id = run["run_id"]

# Ask for its files as a ZIP. A new ZIP takes a moment to build.
run_path = f"/instruments/{run['instrument_id']}/runs/{quote(run_id, safe='')}"
archive = get(f"{run_path}/download-archive")
while archive["status"] != "ready":
    time.sleep(2)
    archive = get(f"{run_path}/download-archive")

# The download link is short-lived and doesn't need the token.
with requests.get(archive["download_url"], stream=True) as download:
    download.raise_for_status()
    with open(f"{run_id}.zip", "wb") as file:
        for chunk in download.iter_content(1024 * 1024):
            file.write(chunk)

print(f"Saved {run_id}.zip")
`;

// The parts of the scene, in the order they come in.
const CODE = 1;
const TERMINAL = 2;
const SAVED = 3;
const ZIP = 4;

/** Milliseconds from the part before to this one. */
const TIME_BEFORE: Record<number, number> = {
  [CODE]: 0,
  [TERMINAL]: 800,
  // The script takes a moment to run before it says that it saved the file.
  [SAVED]: 1000,
  [ZIP]: 400,
};

// How a window or card comes in. Until React has started they are hidden,
// because they come in after that.
const CARD_CLASS =
  "landing-shadow absolute in-data-[motion=waiting]:opacity-0 transition-[opacity,translate,rotate,scale] duration-700 ease-landing";

/**
 * A script in a code window, which comes in the first time it is on screen. Then
 * a terminal comes in and runs it, and the ZIP that it saved. Without motion all
 * of it is there from the start.
 */
export function ScriptReplay() {
  const scene = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(ZIP);

  useLayoutEffect(() => {
    const element = scene.current;
    if (!element) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;

    const showNext = (part: number) => {
      timer = setTimeout(() => {
        setShown(part);
        if (part < ZIP) {
          showNext(part + 1);
        }
      }, TIME_BEFORE[part]);
    };

    return whileMotionAllowed(
      () => {
        setShown(0);
        // Only once, so that a reader who comes back can read the script.
        const stopWatching = watchOnScreen(
          element,
          (isOnScreen) => {
            if (isOnScreen) {
              stopWatching();
              showNext(CODE);
            }
          },
          0.35
        );
        return () => {
          stopWatching();
          clearTimeout(timer);
        };
      },
      () => setShown(ZIP)
    );
  }, []);

  return (
    <div
      className="relative min-h-[634px] min-[601px]:min-h-[620px]"
      ref={scene}
    >
      <CodeWindow isShown={shown >= CODE} />
      <Scene description="The script runs in a terminal and saves the run as 260710_OD595_kinetic_EEE.zip, with one raw file and one processed file.">
        <TerminalWindow hasSaved={shown >= SAVED} isShown={shown >= TERMINAL} />
        <ZipCard isShown={shown >= ZIP} />
      </Scene>
    </div>
  );
}

/** Dark in both themes. The script scrolls inside it. */
function CodeWindow({ isShown }: { isShown: boolean }) {
  return (
    <div
      className={cn(
        CARD_CLASS,
        "dark top-0 right-10 left-0 overflow-hidden rounded-[18px]",
        !isShown && "translate-y-16 scale-95 opacity-0"
      )}
    >
      <CodeBlock
        className="rounded-none border-0 bg-landing-terminal text-[#f5f5f5] [&>div:last-child]:h-[408px] [&>div:last-child]:-outline-offset-3 [&_code]:text-[13.5px] [&_code]:leading-[1.7] [&_pre]:px-[22px] [&_pre]:pt-5 [&_pre]:pb-11"
        code={SCRIPT}
        language="python"
        // The block skips drawing its code while it is off screen, which would
        // leave the window short until then.
        style={{ contentVisibility: "visible" }}
      >
        <CodeBlockHeader className="h-12 border-b-[#333] bg-transparent py-0 pr-2 pl-[22px]">
          <CodeBlockFilename className="text-[#b5b5b5] text-[13.5px]">
            download_latest_run.py
          </CodeBlockFilename>
          <CodeBlockActions>
            <CodeBlockCopyButton aria-label="Copy code" className="size-11" />
          </CodeBlockActions>
        </CodeBlockHeader>
      </CodeBlock>
    </div>
  );
}

function TerminalWindow({
  hasSaved,
  isShown,
}: {
  hasSaved: boolean;
  isShown: boolean;
}) {
  return (
    <div
      className={cn(
        CARD_CLASS,
        "top-[432px] right-0 w-[min(480px,88%)] whitespace-nowrap rounded-2xl border border-[#444] bg-[#2a2a2a] px-4 py-[18px] font-mono text-[#f5f5f5] text-[12.5px] leading-[1.9] min-[601px]:px-[22px] min-[601px]:py-5 min-[601px]:text-sm",
        !isShown && "translate-y-12 opacity-0"
      )}
    >
      <div>
        <span className="text-landing-amber">$</span> python
        download_latest_run.py
      </div>
      <div
        className={cn(
          "transition-opacity duration-200",
          !hasSaved && "opacity-0"
        )}
      >
        Saved {kineticRun.id}.zip
      </div>
    </div>
  );
}

function ZipCard({ isShown }: { isShown: boolean }) {
  return (
    <div
      className={cn(
        CARD_CLASS,
        "top-[538px] left-0 flex rotate-[-3deg] items-center gap-3.5 rounded-2xl border bg-card py-4 pr-5 pl-4 min-[601px]:top-[520px] min-[601px]:left-9",
        !isShown && "translate-y-12 rotate-[4deg] scale-95 opacity-0"
      )}
    >
      <span className="flex h-[54px] w-11 items-center justify-center rounded-lg bg-landing-magenta font-semibold text-[13px] text-landing-ink">
        ZIP
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="font-medium font-mono text-sm">
          {kineticRun.id}.zip
        </span>
        <span className="text-[13.5px] text-muted-foreground">
          1 raw file, 1 processed file
        </span>
      </span>
    </div>
  );
}

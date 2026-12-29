import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockHeader,
} from "@/components/ui/code";
import {
  GuideLink,
  PageWidth,
  SectionHeading,
  TwoColumns,
} from "./layout-parts";
import { kineticRun } from "./runs";
import { Scene } from "./scene";

const highlights = [
  "Authenticate with a token an admin creates in the app, limited to the scopes it needs",
  "List instruments, runs, and files, and filter runs the way the app does",
  "Put a script on a schedule and last night’s plates are counted before you get in",
];

const downloadLatestRunCode = `import time, requests

BASE = "https://datahub.example.com/api/v1"

session = requests.Session()
session.headers["Authorization"] = "Bearer dhub_your_token_here"

# Pick an active instrument and its latest run.
instruments = session.get(f"{BASE}/instruments").json()
iid = next(i["id"] for i in instruments if i["status"] == "active")

runs = session.get(f"{BASE}/instruments/{iid}/runs", params={"per_page": 1}).json()
run_id = runs["data"][0]["run_id"]

# Download the run as a ZIP. On a cache miss the archive builds async, so poll until ready.
url = f"{BASE}/instruments/{iid}/runs/{run_id}/download-archive"
archive = session.get(url, headers={"Accept": "application/json"}).json()

while archive["status"] != "ready":
    time.sleep(2)
    archive = session.get(url, headers={"Accept": "application/json"}).json()

# download_url is a short-lived presigned S3 link and needs no auth.
data = requests.get(archive["download_url"])

with open(f"{run_id}.zip", "wb") as f:
    f.write(data.content)

print(f"Saved {run_id}.zip")
`;

export function ApiScripts() {
  return (
    <section
      className="scroll-mt-5 py-[90px]"
      data-scroll="windows"
      id="api"
      suppressHydrationWarning
    >
      <PageWidth>
        <TwoColumns className="items-center">
          <div className="flex flex-col gap-8">
            <SectionHeading>
              Pull runs into your own analysis scripts
            </SectionHeading>
            <ul className="text-[16.5px] leading-normal">
              {highlights.map((highlight) => (
                <li className="border-t py-4" key={highlight}>
                  {highlight}
                </li>
              ))}
            </ul>
            <GuideLink href="/docs/api">API reference</GuideLink>
          </div>
          <div className="relative min-h-[620px] [--rise:var(--windows,1)]">
            <CodeWindow />
            <Scene description="The script runs in a terminal and saves the run as 260710_OD595_kinetic_EEE.zip, with one raw file and one processed file.">
              <TerminalWindow />
              <ZipCard />
            </Scene>
          </div>
        </TwoColumns>
      </PageWidth>
    </section>
  );
}

/** Dark in both themes. The script scrolls inside it. */
function CodeWindow() {
  return (
    <div className="landing-rise-[60px] dark landing-shadow absolute top-0 right-10 left-0 overflow-hidden rounded-[18px]">
      <CodeBlock
        className="rounded-none border-0 bg-landing-terminal text-[#f5f5f5] [&>div:last-child]:h-[408px] [&>div:last-child]:-outline-offset-3 [&_code]:text-[13.5px] [&_code]:leading-[1.7] [&_pre]:px-[22px] [&_pre]:pt-5 [&_pre]:pb-11"
        code={downloadLatestRunCode}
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

function TerminalWindow() {
  return (
    <div className="landing-rise-[150px] landing-shadow absolute top-[432px] right-0 w-[min(480px,88%)] whitespace-nowrap rounded-2xl border border-[#444] bg-[#2a2a2a] px-4 py-[18px] font-mono text-[#f5f5f5] text-[12.5px] leading-[1.9] min-[601px]:px-[22px] min-[601px]:py-5 min-[601px]:text-sm">
      <div>
        <span className="text-landing-amber">$</span> python
        download_latest_run.py
      </div>
      <div>Saved {kineticRun.id}.zip</div>
    </div>
  );
}

function ZipCard() {
  return (
    <div className="landing-rise-[240px] landing-shadow absolute top-[590px] left-0 flex rotate-[-3deg] items-center gap-3.5 rounded-2xl border bg-card py-4 pr-5 pl-4 min-[601px]:top-[520px] min-[601px]:left-9">
      <span className="flex h-[54px] w-11 items-center justify-center rounded-lg bg-landing-magenta font-semibold text-[13px] text-white">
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

import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { githubUrl } from "@/lib/shared";
import { ButtonLink, SectionHeading, TwoColumns } from "./layout-parts";
import { alice, bob, grace } from "./people";

const layers = [
  {
    name: "Sign-in",
    host: "Google OAuth client",
    drawing: <SignInLayer />,
    face: "#fff",
    edge: "#cfcfcf",
  },
  {
    name: "Web app, API, and MCP server",
    host: "Vercel",
    drawing: <WebAppLayer />,
    face: "#fff",
    edge: "#cfcfcf",
  },
  {
    name: "Database",
    host: "Any PostgreSQL host",
    drawing: <DatabaseLayer />,
    // Darker than the page's indigo.
    face: "#33328f",
    edge: "#181554",
  },
  {
    name: "Storage and processing",
    host: "AWS S3 and Lambda",
    drawing: <StorageLayer />,
    face: "#1d1d1d",
    edge: "#000",
  },
];

export function OpenSource() {
  return (
    <section className="mx-[5%] overflow-hidden rounded-[40px] bg-landing-coral p-6 text-landing-ink [--focus-ring:var(--color-landing-ink)] min-[601px]:p-12">
      <TwoColumns className="items-center">
        <div className="flex flex-col gap-7">
          <SectionHeading>Data Hub is free and open source</SectionHeading>
          <p className="max-w-[460px] text-pretty text-[19px] leading-normal">
            You host Data Hub on your own cloud accounts, so your lab’s data
            stays on systems you control. The code is MIT licensed and free to
            use. Hosting is the only cost.
          </p>
          <div className="flex flex-wrap gap-3">
            <ButtonLink arrow href="/docs/self-hosting" variant="ink">
              Deploy Data Hub
            </ButtonLink>
            <ButtonLink href={githubUrl} variant="inkOutline">
              Read the code on GitHub
            </ButtonLink>
          </div>
        </div>
        <div className="@container">
          <LayerStack />
        </div>
      </TwoColumns>
    </section>
  );
}

/**
 * Four layers that are drawn at 300 x 300 px and turned to lie flat. The
 * stack's center, scale, spacing and label size follow the room it has. The
 * negative margins take off the empty room above and below the layers.
 *
 * It is no wider than the drawing and its longest label, so that beside the text
 * the labels end at the card's padding.
 */
function LayerStack() {
  return (
    <div
      className="landing-play-[1500ms] relative -mt-[26px] @min-[440px]:-mt-[35px] @min-[620px]:-mt-8 -mb-[15px] @min-[440px]:-mb-[18px] @min-[620px]:-mb-2 @min-[440px]:h-[540px] @min-[620px]:h-[656px] h-[430px] @min-[440px]:max-w-[534px] @min-[620px]:max-w-[720px] max-w-[416px] @max-[280px]:[--center:74px] @max-[280px]:[--label:154px] @max-[280px]:[--scale:0.34] @min-[440px]:[--center:158px] @min-[440px]:[--gap:104px] @min-[440px]:[--label:322px] @min-[440px]:[--scale:0.7] @min-[620px]:[--center:226px] @min-[620px]:[--gap:122px] @min-[620px]:[--label:452px] @min-[620px]:[--scale:1] [--center:98px] [--gap:92px] [--label:204px] [--open:1] [--scale:0.45] moving:[--open:var(--played)] min-[941px]:ml-auto"
      data-plays="0.7"
      suppressHydrationWarning
    >
      {/* Bottom layer first, so that each one covers the one below it. */}
      {layers
        .map(({ drawing, edge, face, name }, index) => (
          <Layer edge={edge} face={face} key={name} level={index - 1.5}>
            {drawing}
          </Layer>
        ))
        .reverse()}
      <ul>
        {layers.map(({ host, name }, index) => (
          <li
            className="absolute right-0 left-(--label) flex -translate-y-1/2 flex-col gap-0.5 moving:opacity-(--open)"
            key={name}
            style={{ top: `calc(50% + ${index - 1.5} * var(--gap))` }}
          >
            <span className="font-medium @min-[620px]:text-[19px] text-[15px] leading-[1.2] tracking-[-0.02em]">
              {name}
            </span>
            <span className="@min-[620px]:text-base text-[15px] leading-[1.3]">
              {host}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Many hard shadows, each a little further out, that read as a solid edge. */
function edgeShadow(color: string) {
  return Array.from({ length: 14 }, (_, index) => {
    const step = (index + 1) / 14;
    return `${(-8.7 * step).toFixed(1)}px ${(11.1 * step).toFixed(1)}px 0 ${color}`;
  }).join(", ");
}

function Layer({
  children,
  edge,
  face,
  level,
}: {
  children: ReactNode;
  edge: string;
  face: string;
  /** Distance from the middle of the stack, in layers. */
  level: number;
}) {
  return (
    <div
      aria-hidden="true"
      className="absolute top-1/2 left-(--center) -mt-[150px] -ml-[150px] size-[300px] rounded-[30px] p-[30px]"
      style={{
        backgroundColor: face,
        boxShadow: edgeShadow(edge),
        // The stack opens from 24% of its full spacing.
        transform: `translateY(calc(${level} * var(--gap) * (0.24 + 0.76 * var(--open)))) scale(var(--scale)) perspective(1800px) rotateX(54deg) rotateZ(-38deg)`,
      }}
    >
      {children}
    </div>
  );
}

// The layers look the same in both themes, so nothing in them uses theme
// colors, and avatars keep their light ones.

function SignInLayer() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 font-medium">
      <div className="flex gap-2.5">
        {[alice, bob, grace].map((person) => (
          <span
            className={cn(
              "flex size-[46px] items-center justify-center rounded-full",
              person.avatar
            )}
            key={person.name}
          >
            {person.initials}
          </span>
        ))}
      </div>
      <span className="rounded-[10px] bg-landing-ink px-[22px] py-[15px] text-[17px] text-white leading-[1.3]">
        Sign in with Google
      </span>
    </div>
  );
}

const PURPLE = "var(--color-landing-purple)";
const INDIGO = "var(--color-landing-indigo)";
const MAGENTA = "var(--color-landing-magenta)";
const CORAL = "var(--color-landing-coral)";
const AMBER = "var(--color-landing-amber)";
const YELLOW = "var(--color-landing-yellow)";

const WEB_APP_WELLS = [
  [INDIGO, INDIGO, PURPLE, MAGENTA, CORAL, AMBER],
  [PURPLE, MAGENTA, CORAL, AMBER, PURPLE, MAGENTA],
  [CORAL, AMBER, PURPLE, MAGENTA, CORAL, AMBER],
  [PURPLE, MAGENTA, CORAL, AMBER, AMBER, YELLOW],
];

function WebAppLayer() {
  return (
    <div className="grid h-full grid-cols-[62px_minmax(0,1fr)] gap-4">
      <div className="rounded-[10px] bg-[#e6e6e6]" />
      <div className="grid grid-rows-[18px_34px_minmax(0,1fr)] gap-3.5">
        <span className="w-[70%] rounded-[5px] bg-landing-ink" />
        <span className="rounded-lg bg-[#e6e6e6]" />
        <div className="grid h-full grid-cols-6 gap-1 *:rounded-sm">
          {WEB_APP_WELLS.flatMap((row, rowIndex) =>
            row.map((color, columnIndex) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: the wells never move, and colors repeat.
                key={`${rowIndex}-${columnIndex}`}
                style={{ backgroundColor: color }}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// The first three are the runs that the files are sorted into further up the
// page.
const DATABASE_ROWS = [
  { id: "RUN001", files: 3, status: "bg-white/85" },
  { id: "RUN002", files: 3, status: "bg-white/85" },
  { id: "RUN003", files: 3, status: "bg-white/85" },
  { id: "RUN004", files: 96, status: "bg-landing-coral" },
  { id: "RUN005", files: 1, status: "bg-white/85" },
];

/** A table of runs. */
function DatabaseLayer() {
  const row =
    "grid grid-cols-[88px_68px_minmax(0,1fr)] *:flex *:items-center *:pl-2.5";
  return (
    <div className="grid h-full grid-rows-6 overflow-hidden rounded-[10px] border-[1.5px] border-white/35 font-mono text-base text-white">
      <div
        className={cn(
          row,
          "divide-x-[1.5px] divide-landing-ink/25 bg-landing-amber font-semibold text-landing-ink"
        )}
      >
        <span>run_id</span>
        <span>files</span>
        <span>status</span>
      </div>
      {DATABASE_ROWS.map(({ files, id, status }) => (
        <div
          className={cn(
            row,
            "divide-x-[1.5px] divide-white/35 border-white/35 border-t-[1.5px]"
          )}
          key={id}
        >
          <span>{id}</span>
          <span>{files}</span>
          <span>
            <span className={cn("h-2.5 w-[46px] rounded-full", status)} />
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Raw files, which a Lambda turns into results. The layer above covers the
 * corner at the top right, so the Lambda is below the middle.
 */
function StorageLayer() {
  return (
    <div className="flex h-full justify-between">
      <div className="flex flex-col justify-between">
        <StoredFile color="#fff">CSV</StoredFile>
        <StoredFile color="#fff">TIF</StoredFile>
        <StoredFile color="#fff">CSV</StoredFile>
      </div>
      <div className="flex items-center gap-0.5 pt-24 text-white">
        <ArrowRight className="size-6" strokeWidth={3} />
        <svg className="size-16 text-landing-ink" viewBox="0 0 64 64">
          <title>Lambda</title>
          <rect fill={AMBER} height="64" rx="16" width="64" />
          <path
            d="M22 16h3.5c2.4 0 3.8 1 4.7 3.4L38 43.6c.8 2.4 2.2 3.4 4.6 3.4H44M32.6 27.5 21 47"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="5.5"
          />
        </svg>
        <ArrowRight className="size-6" strokeWidth={3} />
      </div>
      <div className="flex flex-col justify-between">
        <StoredFile color={MAGENTA} />
        <StoredFile color={CORAL} />
        <StoredFile color={PURPLE} />
      </div>
    </div>
  );
}

/** A page with a folded corner. It has its file type on it, or else a chart. */
function StoredFile({ children, color }: { children?: string; color: string }) {
  return (
    <svg className="h-[70px] w-[60px]" viewBox="0 0 60 70">
      <title>{children ?? "Result"}</title>
      <path
        d="M7 0H42L60 18V63a7 7 0 0 1-7 7H7a7 7 0 0 1-7-7V7a7 7 0 0 1 7-7Z"
        fill={color}
      />
      <path d="M42 0V13a5 5 0 0 0 5 5H60Z" fill="#000" fillOpacity="0.28" />
      {children ? (
        <text
          className="fill-landing-ink font-mono font-semibold text-[17px]"
          textAnchor="middle"
          x="30"
          y="54"
        >
          {children}
        </text>
      ) : (
        <path
          d="M15.5 56V46M25.5 56V34M35.5 56V41M45.5 56V28"
          stroke="#fff"
          strokeWidth="7"
        />
      )}
    </svg>
  );
}

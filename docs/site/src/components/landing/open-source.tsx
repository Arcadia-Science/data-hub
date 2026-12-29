import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { githubUrl } from "@/lib/shared";
import { ButtonLink, PageWidth, TwoColumns } from "./layout-parts";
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
    face: "var(--color-landing-indigo)",
    edge: "#07044d",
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
    <section className="mx-4 mb-4 overflow-hidden rounded-[40px] bg-landing-coral text-landing-ink [--focus-ring:var(--color-landing-ink)]">
      <PageWidth className="py-18">
        <TwoColumns className="items-center">
          <div className="flex flex-col gap-7">
            <h2 className="text-balance font-medium text-[clamp(40px,5.2vw,76px)] leading-none tracking-[-0.05em]">
              Data Hub is free and open source
            </h2>
            <p className="max-w-[460px] text-pretty text-[19px] leading-normal">
              Deploy it to your own accounts, and your instrument data stays on
              systems you control. The code is on GitHub under the MIT license,
              so you only pay for hosting.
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
      </PageWidth>
    </section>
  );
}

/**
 * Four layers that are drawn at 300 x 300 px and turned to lie flat. The
 * stack's center, scale, spacing and label size follow the room it has.
 */
function LayerStack() {
  return (
    <div
      className="relative @min-[440px]:h-[540px] @min-[620px]:h-[656px] h-[430px] @min-[440px]:[--center:158px] @min-[440px]:[--gap:104px] @min-[440px]:[--label:322px] @min-[440px]:[--scale:0.7] @min-[620px]:[--center:226px] @min-[620px]:[--gap:122px] @min-[620px]:[--label:462px] @min-[620px]:[--scale:1] [--center:98px] [--gap:92px] [--label:204px] [--open:1] [--scale:0.45] moving:[--open:var(--stack,1)]"
      data-scroll="stack"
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
            <span className="@min-[620px]:text-base text-[13.5px] leading-[1.3]">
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
const DARK_GRAY = "#3a3a3a";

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
        <Tiles className="gap-1 rounded-sm" rows={WEB_APP_WELLS} />
      </div>
    </div>
  );
}

// The width of the second column in each row of the drawn database table.
const DATABASE_ROWS = [90, 120, 70, 110, 84, 100];

function DatabaseLayer() {
  return (
    <div className="flex h-full flex-col justify-between">
      {DATABASE_ROWS.map((width) => (
        <div
          className="grid h-3.5 gap-3 *:rounded-sm"
          key={width}
          style={{ gridTemplateColumns: `26px ${width}px 1fr` }}
        >
          <span className="bg-landing-amber" />
          <span className="bg-white/85" />
          <span className="bg-white/35" />
        </div>
      ))}
    </div>
  );
}

const STORAGE_TILES = [
  [DARK_GRAY, AMBER, DARK_GRAY, DARK_GRAY],
  [MAGENTA, DARK_GRAY, DARK_GRAY, AMBER],
  [DARK_GRAY, YELLOW, DARK_GRAY, DARK_GRAY],
  [PURPLE, DARK_GRAY, DARK_GRAY, MAGENTA],
];

function StorageLayer() {
  return <Tiles className="gap-3 rounded-lg" rows={STORAGE_TILES} />;
}

/** A grid of colored tiles. Its corner radius is the tiles' radius. */
function Tiles({
  className,
  rows,
}: {
  className: string;
  rows: readonly (readonly string[])[];
}) {
  return (
    <div
      className={cn("grid h-full *:rounded-[inherit]", className)}
      style={{
        gridTemplateColumns: `repeat(${rows[0].length}, minmax(0, 1fr))`,
      }}
    >
      {rows.flatMap((row, rowIndex) =>
        row.map((color, columnIndex) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the tiles never move, and colors repeat.
            key={`${rowIndex}-${columnIndex}`}
            style={{ backgroundColor: color }}
          />
        ))
      )}
    </div>
  );
}

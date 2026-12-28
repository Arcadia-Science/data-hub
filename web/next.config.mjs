import path from "node:path";
import { fileURLToPath } from "node:url";
import { withMicrofrontends } from "@vercel/microfrontends/next/config";

const appDir = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // `web/AGENTS.md` carries its own Next.js guidance. Without this, every
  // `next dev` writes its managed block back into that file.
  agentRules: false,

  // React Compiler memoizes client components and hooks at build time. It runs
  // through `babel-plugin-react-compiler`, the stable implementation. The Rust
  // port (`experimental.turbopackRustReactCompiler`) builds faster but is still
  // experimental. When the compiler finds code that breaks the Rules of React,
  // or code it can't handle yet, it leaves that component uncompiled.
  //
  // Manual `useMemo`, `useCallback`, and `memo` calls still matter in the
  // components it leaves uncompiled, and in the ones the MCP run report shares,
  // because `mcp-apps/vite.config.ts` doesn't run the compiler. The few others
  // are in shadcn's files, keep a value stable for an effect, or have a comment.
  reactCompiler: {
    environment: {
      // The default can differ between compiler versions, so it's spelled out.
      // `true` keeps every value from a `useMemo` or `useCallback` as stable
      // as the code asks. With `false`, the compiler skips components whose
      // manual memoization it can't match, such as the plate viewers.
      enablePreserveExistingMemoizationGuarantees: true,
    },
  },

  // The MCP server moved from `/api/v1/mcp` to `/mcp/v1`. MCP client configs
  // (Claude Desktop, Cursor, …) live on end users' machines and can't be
  // migrated for them, so the old paths keep working. 308 preserves the POST
  // method and body that the streamable-HTTP transport depends on.
  async redirects() {
    return [
      {
        source: "/api/v1/mcp",
        destination: "/mcp/v1",
        permanent: true,
      },
      {
        source: "/api/v1/mcp/schema.json",
        destination: "/mcp/v1/schema.json",
        permanent: true,
      },
    ];
  },

  // `listChangelogEntries` reads these with `fs`. The tracer cannot follow
  // that call, so a deployment would ship an empty changelog without this.
  // The layout reads the list on every signed-in page, including nested
  // routes such as `/instruments/[instrumentId]/runs/[runId]`.
  outputFileTracingIncludes: {
    "/": ["./content/changelog/**/*.md"],
    "/*": ["./content/changelog/**/*.md"],
    "/**": ["./content/changelog/**/*.md"],
    "/**/*": ["./content/changelog/**/*.md"],
  },

  async headers() {
    return [
      {
        // Says "don't index me" where a `<meta>` tag can't: JSON, redirects,
        // errors. The three icon files opt out — they become our favicon.
        source: "/((?!favicon\\.ico|icon\\.|apple-icon\\.).*)",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },

  // Next.js 16.3 turned this on, and it can leave an idle tab prefetching every
  // visible link in a loop (https://github.com/vercel/next.js/issues/97135).
  // Remove once a release fixes that and an idle production tab stays quiet.
  experimental: {
    optimisticRouting: false,
    // Like `agentRules` above: without this, every `next dev` writes an
    // upgrade-reminders block into `web/AGENTS.md`.
    agentUpgrade: false,
  },
};

const withMfe = withMicrofrontends(nextConfig);

// Pin after `withMicrofrontends` so Turbopack writes into `web/.next`.
// An older disk cache stored assets under a `web/` prefix and restored
// them into `web/web/.next` on every `make dev`.
export default {
  ...withMfe,
  outputFileTracingRoot: appDir,
  turbopack: { ...withMfe.turbopack, root: appDir },
  // `npm run docs:screenshots` runs its own dev server. A separate output
  // folder keeps it from fighting a running `make dev` over `.next`.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
};

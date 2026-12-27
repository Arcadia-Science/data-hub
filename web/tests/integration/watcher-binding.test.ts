import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { instruments, personalAccessTokens, watchers } from "@/lib/db/schema";
import {
  api,
  closeTestDb,
  getTestDb,
  resetDb,
  seedTestUser,
} from "@/tests/integration/helpers";

// Cross-control IDOR guard: a watchers:report (or :read) PAT may only
// operate on the watcher it registered. Bound endpoints are exercised
// parametrically so none regress. Session denial is covered by the
// unit suite (`decideWatcherBinding`) and machine-routes-reject-session.

const WATCHER_SCOPES = [
  "watchers:report",
  "watchers:read",
  "instruments:read",
  "instruments:write",
] as const;

// A settings change from the instrument PC, based on no earlier revision.
const PC_CHANGE = {
  base_revision: null,
  settings: {
    watch_directory: "/data/plate",
    file_patterns: ["*.csv"],
    run_detection: { pattern: "^([^_]+)", recursive: false },
    upload_mode: "auto",
    stability_period_seconds: 5,
    max_stability_wait_seconds: 300,
    upload_parallelism: 4,
  },
};

describe("Watcher PAT binding", () => {
  let tokenA: string;
  let tokenIdA: string;
  let tokenB: string;
  let watcherAId: string;
  let watcherBId: string;

  beforeAll(async () => {
    await resetDb();
    ({ token: tokenA, tokenId: tokenIdA } = await seedTestUser({
      scopes: [...WATCHER_SCOPES],
    }));
    ({ token: tokenB } = await seedTestUser({
      scopes: [...WATCHER_SCOPES],
    }));

    const db = getTestDb();
    await db.insert(instruments).values([
      {
        id: "binding-instr-a",
        displayName: "Binding Instrument A",
        status: "active",
      },
      {
        id: "binding-instr-b",
        displayName: "Binding Instrument B",
        status: "active",
      },
    ]);

    const regA = await api("/api/v1/watchers/register", {
      method: "POST",
      token: tokenA,
      body: {
        instrument_id: "binding-instr-a",
        hostname: "pc-a",
      },
    });
    expect(regA.status).toBe(201);
    watcherAId = (await regA.json()).watcher_id;

    const regB = await api("/api/v1/watchers/register", {
      method: "POST",
      token: tokenB,
      body: {
        instrument_id: "binding-instr-b",
        hostname: "pc-b",
      },
    });
    expect(regB.status).toBe(201);
    watcherBId = (await regB.json()).watcher_id;

    // Config push seeds a checksum so the config-checksum GET can return 200
    // for the owner token (404 "no config" would mask a binding failure).
    const cfgRes = await api(`/api/v1/watchers/${watcherAId}/config`, {
      method: "PUT",
      token: tokenA,
      body: {
        config_yaml: "instrument:\n  watch_directory: /tmp/a\n",
        config_checksum: "checksum-a",
      },
    });
    expect(cfgRes.status).toBe(200);
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it("POST /watchers/register records registered_by_token for the PAT", async () => {
    const db = getTestDb();
    const [row] = await db
      .select({ registeredByToken: watchers.registeredByToken })
      .from(watchers)
      .where(eq(watchers.id, watcherAId))
      .limit(1);
    expect(row?.registeredByToken).toBe(tokenIdA);
  });

  // Parametrized across the full watcher-operational surface so a future
  // endpoint can't silently skip enforceWatcherBinding.
  const boundCases: {
    name: string;
    method: "GET" | "POST" | "PUT";
    path: (id: string) => string;
    body?: unknown;
    ownStatus: number;
  }[] = [
    {
      name: "heartbeat",
      method: "POST",
      path: (id) => `/api/v1/watchers/${id}/heartbeat`,
      body: { status: "watching" },
      ownStatus: 200,
    },
    {
      name: "config",
      method: "PUT",
      path: (id) => `/api/v1/watchers/${id}/config`,
      body: {
        config_yaml: "instrument:\n  watch_directory: /tmp/cross\n",
        config_checksum: "checksum-cross",
      },
      ownStatus: 200,
    },
    {
      name: "events",
      method: "POST",
      path: (id) => `/api/v1/watchers/${id}/events`,
      body: {
        events: [
          {
            event_type: "watcher_started",
            timestamp: new Date().toISOString(),
            message: "binding test",
          },
        ],
      },
      ownStatus: 201,
    },
    {
      name: "config-checksum",
      method: "GET",
      path: (id) => `/api/v1/watchers/${id}/config-checksum`,
      ownStatus: 200,
    },
    {
      name: "upload-queue",
      method: "GET",
      path: (id) => `/api/v1/watchers/${id}/upload-queue`,
      ownStatus: 200,
    },
    {
      name: "update-check",
      method: "GET",
      path: (id) => `/api/v1/watchers/${id}/update-check`,
      ownStatus: 200,
    },
  ];

  for (const c of boundCases) {
    it(`${c.name}: own token succeeds`, async () => {
      const res = await api(c.path(watcherAId), {
        method: c.method,
        token: tokenA,
        body: c.body,
      });
      expect(res.status).toBe(c.ownStatus);
    });

    it(`${c.name}: cross-token is forbidden`, async () => {
      const res = await api(c.path(watcherAId), {
        method: c.method,
        token: tokenB,
        body: c.body,
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toMatch(/not authorized for this watcher/);
    });
  }

  // Reciprocal: token A cannot drive watcher B either.
  it("heartbeat: token A cannot drive watcher B", async () => {
    const res = await api(`/api/v1/watchers/${watcherBId}/heartbeat`, {
      method: "POST",
      token: tokenA,
      body: { status: "stopped" },
    });
    expect(res.status).toBe(403);
  });

  describe("TOFU claim on null binding", () => {
    const tofuInstrumentId = "binding-instr-tofu";
    let tofuWatcherId: string;

    beforeEach(async () => {
      await resetDb();
      ({ token: tokenA, tokenId: tokenIdA } = await seedTestUser({
        scopes: [...WATCHER_SCOPES],
      }));
      ({ token: tokenB } = await seedTestUser({
        scopes: [...WATCHER_SCOPES],
      }));

      const db = getTestDb();
      await db.insert(instruments).values({
        id: tofuInstrumentId,
        displayName: "TOFU Instrument",
        status: "active",
      });

      // Pre-binding row: insert directly with null registered_by_token to
      // simulate a watcher that existed before the binding column.
      const [row] = await db
        .insert(watchers)
        .values({
          instrumentId: tofuInstrumentId,
          hostname: "tofu-pc",
          status: "registered",
          registeredByToken: null,
        })
        .returning({ id: watchers.id });
      tofuWatcherId = row.id;
    });

    it("first token claims the null binding; second is denied", async () => {
      const claim = await api(`/api/v1/watchers/${tofuWatcherId}/heartbeat`, {
        method: "POST",
        token: tokenA,
        body: { status: "watching" },
      });
      expect(claim.status).toBe(200);

      const db = getTestDb();
      const [bound] = await db
        .select({ registeredByToken: watchers.registeredByToken })
        .from(watchers)
        .where(eq(watchers.id, tofuWatcherId))
        .limit(1);
      expect(bound?.registeredByToken).toBe(tokenIdA);

      const denied = await api(`/api/v1/watchers/${tofuWatcherId}/heartbeat`, {
        method: "POST",
        token: tokenB,
        body: { status: "stopped" },
      });
      expect(denied.status).toBe(403);

      // Claimant can keep operating.
      const again = await api(`/api/v1/watchers/${tofuWatcherId}/heartbeat`, {
        method: "POST",
        token: tokenA,
        body: { status: "watching" },
      });
      expect(again.status).toBe(200);
    });

    // A claim through this route also allows a settings change, on purpose
    // (see the comment in the route).
    it("a settings change from the PC claims the null binding; another token is denied", async () => {
      const path = `/api/v1/watchers/${tofuWatcherId}/config-revisions/from-pc`;
      const claim = await api(path, {
        method: "POST",
        token: tokenA,
        body: PC_CHANGE,
      });
      expect(claim.status).toBe(201);

      const db = getTestDb();
      const [bound] = await db
        .select({ registeredByToken: watchers.registeredByToken })
        .from(watchers)
        .where(eq(watchers.id, tofuWatcherId));
      expect(bound?.registeredByToken).toBe(tokenIdA);

      const next = {
        base_revision: 1,
        settings: { ...PC_CHANGE.settings, upload_mode: "manual" },
      };
      const denied = await api(path, {
        method: "POST",
        token: tokenB,
        body: next,
      });
      expect(denied.status).toBe(403);
      const deniedHeartbeat = await api(
        `/api/v1/watchers/${tofuWatcherId}/heartbeat`,
        { method: "POST", token: tokenB, body: { status: "watching" } }
      );
      expect(deniedHeartbeat.status).toBe(403);

      // The claimant can keep changing the settings.
      const again = await api(path, {
        method: "POST",
        token: tokenA,
        body: next,
      });
      expect(again.status).toBe(201);
    });
  });

  describe("binding to a revoked token", () => {
    const instrumentId = "binding-instr-revoked";
    let watcherId: string;
    let boundTokenId: string;
    let otherToken: string;
    let otherTokenId: string;

    beforeEach(async () => {
      await resetDb();
      ({ tokenId: boundTokenId } = await seedTestUser({
        scopes: [...WATCHER_SCOPES],
      }));
      ({ token: otherToken, tokenId: otherTokenId } = await seedTestUser({
        scopes: [...WATCHER_SCOPES],
      }));

      const db = getTestDb();
      await db.insert(instruments).values({
        id: instrumentId,
        displayName: "Revoked Binding Instrument",
        status: "active",
      });
      const [row] = await db
        .insert(watchers)
        .values({
          instrumentId,
          hostname: "revoked-pc",
          status: "registered",
          registeredByToken: boundTokenId,
        })
        .returning({ id: watchers.id });
      watcherId = row.id;
    });

    async function changeSettings(token: string) {
      return await api(
        `/api/v1/watchers/${watcherId}/config-revisions/from-pc`,
        { method: "POST", token, body: PC_CHANGE }
      );
    }

    it("refuses a settings change from every other token while the bound token is active", async () => {
      expect((await changeSettings(otherToken)).status).toBe(403);
      const [row] = await getTestDb()
        .select({
          registeredByToken: watchers.registeredByToken,
          configRevision: watchers.configRevision,
        })
        .from(watchers)
        .where(eq(watchers.id, watcherId));
      expect(row).toEqual({
        registeredByToken: boundTokenId,
        configRevision: null,
      });
    });

    it("lets another token claim it with a settings change once the bound token is revoked", async () => {
      const db = getTestDb();
      await db
        .update(personalAccessTokens)
        .set({ revokedAt: new Date() })
        .where(eq(personalAccessTokens.id, boundTokenId));
      expect((await changeSettings(otherToken)).status).toBe(201);
      const [row] = await db
        .select({ registeredByToken: watchers.registeredByToken })
        .from(watchers)
        .where(eq(watchers.id, watcherId));
      expect(row?.registeredByToken).toBe(otherTokenId);
    });

    async function heartbeat(token: string) {
      return await api(`/api/v1/watchers/${watcherId}/heartbeat`, {
        method: "POST",
        token,
        body: { status: "watching" },
      });
    }

    it("lets another token claim it even though the binding was never cleared", async () => {
      const db = getTestDb();
      // Set `revoked_at` directly so the binding stays in place. This is the
      // state an in-flight request leaves behind when the revoke clears
      // bindings before that request binds the watcher.
      await db
        .update(personalAccessTokens)
        .set({ revokedAt: new Date() })
        .where(eq(personalAccessTokens.id, boundTokenId));

      const res = await heartbeat(otherToken);
      expect(res.status).toBe(200);

      const [row] = await db
        .select({ registeredByToken: watchers.registeredByToken })
        .from(watchers)
        .where(eq(watchers.id, watcherId));
      expect(row?.registeredByToken).toBe(otherTokenId);
    });

    it("still denies another token while the bound token is active", async () => {
      const res = await heartbeat(otherToken);
      expect(res.status).toBe(403);

      const [row] = await getTestDb()
        .select({ registeredByToken: watchers.registeredByToken })
        .from(watchers)
        .where(eq(watchers.id, watcherId));
      expect(row?.registeredByToken).toBe(boundTokenId);
    });
  });
});

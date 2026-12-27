import { and, count, eq, isNull } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { actorColumns, actorRefFromAuth } from "@/lib/api/actor";
import { authorize, requireAdminForSession } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import {
  getInstrumentWatcherInfo,
  instrumentWatcherToRest,
  NO_WATCHER_INFO,
} from "@/lib/api/instrument-watchers";
import { retentionToRest } from "@/lib/api/local-deletion/wire";
import { patchInstrumentBody, readJsonBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import {
  deregisterInstrumentWatchers,
  refuseWatcherTokenAdmin,
} from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { instrumentRuns, instruments } from "@/lib/db/schema";

export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ instrumentId: string }> }
  ) => {
    const authResult = await authorize(request, "instruments:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { instrumentId } = await params;

    const [instrument] = await db
      .select()
      .from(instruments)
      .where(eq(instruments.id, instrumentId))
      .limit(1);

    if (!instrument) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    // The run count excludes soft-deleted runs. The watcher is the one active
    // registration, if any.
    const [runCountResult, infoById] = await Promise.all([
      db
        .select({ value: count() })
        .from(instrumentRuns)
        .where(
          and(
            eq(instrumentRuns.instrumentId, instrumentId),
            isNull(instrumentRuns.deletedAt)
          )
        ),
      getInstrumentWatcherInfo([instrumentId]),
    ]);
    const info = infoById.get(instrumentId) ?? NO_WATCHER_INFO;

    return Response.json({
      id: instrument.id,
      display_name: instrument.displayName,
      status: instrument.status,
      instrument_type: instrument.instrumentType,
      created_at: instrument.createdAt,
      updated_at: instrument.updatedAt,
      run_count: runCountResult[0].value,
      watcher: instrumentWatcherToRest(info.watcher, authResult),
      connection: info.connection,
      past_watcher_count: info.pastWatcherCount,
      local_retention: retentionToRest({
        days: instrument.localRetentionDays,
        mode: instrument.localRetentionMode,
        updatedAt: instrument.localRetentionUpdatedAt,
        version: instrument.localRetentionVersion,
      }),
    });
  }
);

export const PATCH = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ instrumentId: string }> }
  ) => {
    const authResult = await authorize(request, "instruments:write");
    if (authResult instanceof Response) {
      return authResult;
    }

    // Browser callers (the Edit dialog and the "Confirm pending" button on
    // `/instruments`) must additionally be admins. A token that ever
    // registered a watcher is refused, even for its own instrument: the
    // watcher never edits instruments, so a lab PC's token has no reason to
    // rename, retype, retire or confirm one. Other tokens pass on the
    // `instruments:write` scope alone, so existing automation keeps working.
    const adminGate =
      (await requireAdminForSession(authResult)) ??
      (await refuseWatcherTokenAdmin(
        authResult,
        "A watcher's token can't change instruments"
      ));
    if (adminGate) {
      return adminGate;
    }

    const { instrumentId } = await params;
    const actor = actorRefFromAuth(authResult);

    const body = await readJsonBody(request, patchInstrumentBody);
    if (body instanceof Response) {
      return body;
    }

    const [existing] = await db
      .select({ id: instruments.id, status: instruments.status })
      .from(instruments)
      .where(eq(instruments.id, instrumentId))
      .limit(1);

    if (!existing) {
      return apiError(404, NOT_FOUND, `Instrument '${instrumentId}' not found`);
    }

    // Typed against the table so a misspelled audit column is a type error.
    const updates: Partial<typeof instruments.$inferInsert> = {};
    if (body.status !== undefined) {
      updates.status = body.status;
      // Keep the retirement audit fields in lockstep with the status: only an
      // `inactive` instrument has a retirer.
      if (body.status === "inactive") {
        const { userId, tokenId } = actorColumns(actor);
        updates.retiredAt = new Date();
        updates.retiredBy = userId;
        updates.retiredByToken = tokenId;
      } else {
        updates.retiredAt = null;
        updates.retiredBy = null;
        updates.retiredByToken = null;
      }
      // Confirming a pending instrument starts its watcher's clock for a first
      // check-in: the watcher refuses to start before this.
      if (existing.status === "pending" && body.status === "active") {
        updates.confirmedAt = new Date();
      }
    }
    if (body.display_name !== undefined) {
      updates.displayName = body.display_name;
    }
    if (body.instrument_type !== undefined) {
      updates.instrumentType = body.instrument_type;
    }

    if (Object.keys(updates).length === 0) {
      return apiError(400, VALIDATION_ERROR, "No valid fields to update");
    }

    // Retirement flips the status and tears down every watcher; both run in one
    // transaction so a mid-teardown failure can't leave the instrument
    // `inactive` while its watchers stay live and heartbeating.
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(instruments)
        .set(updates)
        .where(eq(instruments.id, instrumentId))
        .returning({
          id: instruments.id,
          display_name: instruments.displayName,
          status: instruments.status,
          instrument_type: instruments.instrumentType,
          created_at: instruments.createdAt,
          updated_at: instruments.updatedAt,
        });

      // A retired instrument has no live agent, so always tear down its watchers,
      // attributing the teardown to the same actor that retired it.
      if (updates.status === "inactive") {
        await deregisterInstrumentWatchers(instrumentId, actor, tx);
      }

      return row;
    });

    return Response.json(updated);
  }
);

import { and, desc, eq, gte, inArray } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { authorize, authorizeToken } from "@/lib/api/auth";
import { apiError, NOT_FOUND, VALIDATION_ERROR } from "@/lib/api/errors";
import { readJsonBody, watcherEventBody } from "@/lib/api/openapi";
import { withApiRoute } from "@/lib/api/route-handler";
import {
  isValidUUID,
  parseDateParam,
  parseIntParam,
} from "@/lib/api/validators";
import { enforceWatcherBinding, findActiveWatcher } from "@/lib/api/watchers";
import { db } from "@/lib/db";
import { watcherEvents, watcherEventTypeEnum } from "@/lib/db/schema";
import { stampNewStopEvents } from "@/lib/watchers/stop-reasons";

// Derived from the Drizzle enum so adding a new event type is a one-line
// schema change — historically this was a hand-maintained Set and drifted
// from the DB enum (the auto-update events were defined in the schema but
// silently 400'd here, dropping the entire batch they appeared in).
//
// This set covers every type, for the `event_type` filter of the list below.
// The POST body schema (`watcherEventBody`) leaves out the types that only
// Data Hub writes, such as `upload_requests_cancelled`.
const VALID_EVENT_TYPES = new Set<string>(watcherEventTypeEnum.enumValues);

export const POST = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    // PAT-only: sessions carry `*` and would let any member inject fake
    // watcher events. GET below stays session-reachable for the dashboard.
    const authResult = await authorizeToken(request, "watchers:report");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }

    const watcher = await findActiveWatcher(watcherId);
    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    const bindingError = await enforceWatcherBinding(authResult, watcher);
    if (bindingError) {
      return bindingError;
    }

    const body = await readJsonBody(request, watcherEventBody);
    if (body instanceof Response) {
      return body;
    }

    const received: (typeof watcherEvents.$inferInsert & {
      timestamp: Date;
    })[] = [];
    for (let i = 0; i < body.events.length; i += 1) {
      const evt = body.events[i];
      const ts = new Date(evt.timestamp);
      if (Number.isNaN(ts.getTime())) {
        return apiError(
          400,
          VALIDATION_ERROR,
          `Invalid timestamp at index ${i}`
        );
      }
      received.push({
        watcherId,
        eventType:
          evt.event_type as typeof watcherEvents.$inferInsert.eventType,
        message: evt.message,
        details: evt.details ?? null,
        timestamp: ts,
      });
    }

    // A watcher that is restarting sends its final `stopped` heartbeat, with the
    // reason, right after its stop event. When the heartbeat got here first, copy
    // its reason onto the event (the heartbeat route does the same the other way
    // round).
    const values = stampNewStopEvents(received, watcher, new Date());

    // In a transaction, so a busy database fails it as a 503 the watcher
    // retries. Under PgBouncer the wait happens on `BEGIN`, and a transaction
    // cut off during `BEGIN` or the insert stores nothing. A cut-off
    // autocommit insert may still land, so it would get a 500, and the
    // watcher drops a batch after 3 tries.
    await db.transaction(async (tx) => {
      await tx.insert(watcherEvents).values(values);
    });

    return Response.json({ received: values.length }, { status: 201 });
  }
);

export const GET = withApiRoute(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ watcherId: string }> }
  ) => {
    const authResult = await authorize(request, "watchers:read");
    if (authResult instanceof Response) {
      return authResult;
    }

    const { watcherId } = await params;
    if (!isValidUUID(watcherId)) {
      return apiError(400, VALIDATION_ERROR, "Invalid watcher ID format");
    }

    const watcher = await findActiveWatcher(watcherId);
    if (!watcher) {
      return apiError(404, NOT_FOUND, `Watcher '${watcherId}' not found`);
    }

    const { searchParams } = request.nextUrl;
    const limit = parseIntParam(searchParams.get("limit"), {
      default: 50,
      min: 1,
      max: 500,
    });
    const since = parseDateParam(searchParams.get("since"));
    const eventTypeFilter = searchParams.get("event_type");

    const conditions = [eq(watcherEvents.watcherId, watcherId)];
    if (since) {
      conditions.push(gte(watcherEvents.timestamp, since));
    }
    if (eventTypeFilter) {
      // Accepts comma-separated types (e.g. "error,upload_failed");
      // silently drops unrecognized values to avoid 400s on typos.
      const types = eventTypeFilter
        .split(",")
        .filter((t) => VALID_EVENT_TYPES.has(t));
      if (types.length > 0) {
        conditions.push(
          inArray(
            watcherEvents.eventType,
            types as (typeof watcherEvents.$inferInsert.eventType)[]
          )
        );
      }
    }

    const rows = await db
      .select({
        id: watcherEvents.id,
        event_type: watcherEvents.eventType,
        message: watcherEvents.message,
        details: watcherEvents.details,
        timestamp: watcherEvents.timestamp,
        created_at: watcherEvents.createdAt,
      })
      .from(watcherEvents)
      .where(and(...conditions))
      .orderBy(desc(watcherEvents.timestamp))
      .limit(limit);

    return Response.json({ data: rows });
  }
);

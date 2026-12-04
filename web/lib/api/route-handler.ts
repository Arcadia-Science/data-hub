import { databaseBusyError } from "@/lib/api/errors";
import {
  canAnswerNothingStored,
  createDbRequestContext,
  runWithDbRequestContext,
} from "@/lib/db/request-context";
import { describeForLog } from "@/lib/db/unavailable";

// This module imports nothing from `@/lib/db` itself, so unit tests that stub
// the database can still load it.

/**
 * Wraps every `/api/v1` route handler. Database work inside it gets a time
 * budget, and when the handler fails because the database is unavailable
 * having stored nothing, the client gets a 503 with `Retry-After` instead of a
 * 500. Any other failure is rethrown as before.
 *
 * `export const GET = withApiRoute(async (request, ctx) => { … });`
 */
export function withApiRoute<Args extends unknown[]>(
  handler: (...args: Args) => Response | Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args): Promise<Response> => {
    const ctx = createDbRequestContext();
    try {
      return await runWithDbRequestContext(ctx, () => handler(...args));
    } catch (error) {
      if (await canAnswerNothingStored(ctx, error)) {
        console.error(
          `[db] database unavailable, answered 503: ${describeForLog(error)}`
        );
        return databaseBusyError();
      }
      throw error;
    }
  };
}

/**
 * The database time budget without the 503, for handlers that shape their own
 * errors (the MCP route).
 */
export function withDbRequestContext<Args extends unknown[], Result>(
  handler: (...args: Args) => Result
): (...args: Args) => Result {
  return (...args: Args) =>
    runWithDbRequestContext(createDbRequestContext(), () => handler(...args));
}

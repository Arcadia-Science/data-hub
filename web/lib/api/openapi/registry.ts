import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  type ResponseConfig,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

extendZodWithOpenApi(z);

export const registry = new OpenAPIRegistry();

registry.registerComponent("securitySchemes", "bearerAuth", {
  type: "http",
  scheme: "bearer",
  description:
    "Personal access tokens begin with `dhub_…` and are restricted by their assigned scopes.",
});

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .openapi("ErrorResponse");

registry.register("ErrorResponse", ErrorBody);

export const instrumentIdParam = z
  .string()
  .openapi({ example: "plate-reader" });
export const runIdParam = z.string().openapi({
  description: "The run ID. Spaces at the start or end are ignored.",
  example: "run-2026-001",
});
export const watcherIdParam = z.string().uuid();
// Path params are always present; avoid z.coerce.number() which Zod 4 treats
// as nullable and which zod-to-openapi then emits as required: false.
export const fileIdParam = z
  .number()
  .int()
  .openapi({
    param: { required: true },
    example: 1,
  });
export const commentIdParam = z
  .string()
  .uuid()
  .openapi({ example: "3f1a2b4c-5d6e-7f80-9a1b-2c3d4e5f6071" });
export const notebookIdParam = z
  .string()
  .uuid()
  .openapi({ example: "9b2c4e1a-7d3f-4a5b-8c6d-0e1f2a3b4c5d" });
export const archiveJobIdParam = z.string().uuid();

export function jsonResponse(
  description: string,
  schema: z.ZodType,
  status?: number
): ResponseConfig {
  return {
    description,
    ...(status ? { status } : {}),
    content: { "application/json": { schema } },
  };
}

export function errorResponses(): Record<
  401 | 403 | 404 | 400 | 409 | 503,
  ResponseConfig
> {
  return {
    400: jsonResponse("Invalid request.", ErrorBody),
    401: jsonResponse("Authentication is required.", ErrorBody),
    403: jsonResponse("The token does not have the required scope.", ErrorBody),
    404: jsonResponse("The requested resource was not found.", ErrorBody),
    409: jsonResponse("The request conflicts with resource state.", ErrorBody),
    // Sent by `withApiRoute` (web/lib/api/route-handler.ts).
    503: {
      ...jsonResponse(
        "The database is busy and nothing was saved. Wait the number of seconds in `Retry-After`, then send the same request again.",
        ErrorBody
      ),
      headers: {
        "Retry-After": {
          description: "Seconds to wait before sending the request again.",
          schema: { type: "integer", example: 10 },
        },
      },
    },
  };
}

export const bearerSecurity = [{ bearerAuth: [] as string[] }];

// Appended to the description of every write route that names an
// instrument, run, file or archive job. See `enforceWatcherTokenInstrument`.
export const WATCHER_TOKEN_OWN_INSTRUMENT =
  "A token that registered a watcher may act only on instruments whose active watcher it registered, and gets 403 for any other.";

import { z } from "zod";
import {
  FILE_LOCAL_COPY,
  RUN_LOCAL_COPY,
} from "@/lib/api/local-deletion/descriptions";
import {
  fileLocalKeptReasonSchema,
  fileLocalStateSchema,
  isoDateTime,
  localCopyStateSchema,
} from "@/lib/api/openapi/schemas/common";

// Shared `ActorUser` wire shape: retired/deregistered/deleted-by actors and
// run attributions all round-trip the same four fields.
export const mcpActorUserSchema = z.object({
  userId: z.string(),
  displayName: z.string(),
  initials: z.string(),
  avatarUrl: z.string().nullable(),
});

// A personal access token that acted on its own. Sits beside the matching
// `*ByUser` field, which is null for token-written rows.
export const mcpActorTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
});

/** What a file says about its copy on the instrument PC. */
export const mcpFileLocalCopyFields = {
  localState: fileLocalStateSchema.nullable().describe(FILE_LOCAL_COPY.state),
  localKeptReason: fileLocalKeptReasonSchema
    .nullable()
    .describe(FILE_LOCAL_COPY.keptReason),
  localStateAt: isoDateTime.nullable().describe(FILE_LOCAL_COPY.stateAt),
};

// One flat object for every state: adding a union member later would break
// clients that hold the old tool list.
export const mcpRunLocalCopySchema = z
  .object({
    state: localCopyStateSchema.describe(RUN_LOCAL_COPY.state),
    date: isoDateTime.nullable().describe(RUN_LOCAL_COPY.date),
    filesDeleted: z.number().int().describe(RUN_LOCAL_COPY.filesDeleted),
    filesNotFound: z.number().int().describe(RUN_LOCAL_COPY.filesNotFound),
    filesKept: z.number().int().describe(RUN_LOCAL_COPY.filesKept),
    filesNotUploaded: z
      .number()
      .int()
      .describe(RUN_LOCAL_COPY.filesNotUploaded),
    filesUnchecked: z.number().int().describe(RUN_LOCAL_COPY.filesUnchecked),
  })
  .describe(RUN_LOCAL_COPY.copy);

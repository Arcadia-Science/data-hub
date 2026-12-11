import { Client } from "@modelcontextprotocol/client";
import {
  type AuthInfo,
  InMemoryTransport,
  McpServer,
} from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock the data-access layer so tests run without a database.
// vi.hoisted ensures the mock data is available when vi.mock factories run
// (vi.mock calls are hoisted above all other imports).
// ---------------------------------------------------------------------------

const {
  MOCK_INSTRUMENT,
  MOCK_GEL_DOC_INSTRUMENT,
  MOCK_INSTRUMENT_DETAIL,
  MOCK_GEL_DOC_INSTRUMENT_DETAIL,
  MOCK_GENERIC_INSTRUMENT_DETAIL,
  MOCK_FILE,
  MOCK_RUN_LIST_ROW,
  mockRunDetail,
  MOCK_RUN_UUID_1,
  MOCK_RUN_UUID_2,
} = vi.hoisted(() => {
  // Zod's uuid() checks RFC variant bits — all-ones / sequential hex fails.
  const runUuid1 = "11111111-1111-4111-a111-111111111111";
  const runUuid2 = "22222222-2222-4222-b222-222222222222";
  const runListRow = {
    id: runUuid1,
    instrument_id: "test-plate-reader",
    instrument_display_name: "Test Plate Reader",
    instrument_type: "plate_reader" as const,
    run_id: "run-1",
    source: "watcher" as const,
    metadata: {},
    created_at: new Date("2025-01-01T00:00:00.000Z"),
    acquired_at: new Date("2025-01-01T00:00:00.000Z"),
    updated_at: new Date("2025-01-01T00:00:00.000Z"),
    deleted_at: null,
    file_count: 1,
    files_completed: 1,
    files_failed: 0,
    files_upload_failed: 0,
    files_waiting_upload: 0,
    files_not_uploaded: 0,
    files_pending_upload: 0,
    files_uploaded: 0,
    files_queued: 0,
    files_processing: 0,
    files_stalled: 0,
    total_size_bytes: 1234,
    error_messages: [] as string[],
    comment_count: 0,
    lab_notebooks: [],
    attributions: [] as Array<{
      userId: string;
      displayName: string;
      initials: string;
      avatarUrl: string | null;
    }>,
  };
  function buildRunDetail(instrumentId: string, runId: string, id: string) {
    return {
      id,
      instrumentId,
      runId,
      source: "watcher" as const,
      watcherId: null,
      metadata: {},
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
      acquiredAt: new Date("2025-01-01T00:00:00.000Z"),
      updatedAt: new Date("2025-01-01T00:00:00.000Z"),
      deletedAt: null,
      deletedBy: null,
      instrumentDisplayName: "Test Plate Reader",
      instrumentType: "plate_reader" as const,
      attributions: [] as Array<{
        userId: string;
        displayName: string;
        initials: string;
        avatarUrl: string | null;
      }>,
    };
  }
  const MOCK_WATCHER = {
    id: "watcher-1",
    hostname: "lab-pc",
    osInfo: "Windows 11",
    version: "1.4.2",
    status: "watching" as const,
    statusReason: null,
    lastHeartbeatAt: new Date("2025-01-01"),
    watchDirectory: "C:\\Data",
    filePatterns: ["*.txt"],
    uploadMode: "auto" as const,
    configState: "none" as const,
    sharedComputerWith: [],
  };
  const ONLINE = { state: "online" as const, reason: null };
  const listBase = {
    activeWatcherId: "watcher-1",
    hasDeregisteredWatcher: false,
    runsThisWeek: 0,
    lastWatcherHeartbeatAt: new Date("2025-01-01"),
    watcher: MOCK_WATCHER,
    connection: ONLINE,
    pastWatcherCount: 0,
  };
  const detailBase = {
    watcher: MOCK_WATCHER,
    connection: ONLINE,
    pastWatcherCount: 0,
    watchersOffline: 0,
    activeWatcherId: "watcher-1",
    activeWatcherHostname: "lab-pc",
    activeWatcherWatchDirectory: "C:\\Data",
    activeWatcherDeregistered: false,
    retiredAt: null,
    retiredBy: null,
    updatedAt: new Date("2024-06-01"),
    lastWatcherHeartbeatAt: new Date("2025-01-01"),
  };
  const plateReaderInstrument = {
    id: "test-plate-reader",
    displayName: "Test Plate Reader",
    status: "active" as const,
    instrumentType: "plate_reader",
    filePatterns: ["*.txt"],
    runCount: 3,
    lastRunAt: new Date("2025-01-01"),
    watcherCount: 1,
    watchersOnline: 1,
    createdAt: new Date("2024-01-01"),
    ...listBase,
    runsThisWeek: 1,
  };
  const gelDocInstrument = {
    id: "test-gel-doc",
    displayName: "Test Gel Doc",
    status: "active" as const,
    instrumentType: "gel_doc",
    filePatterns: ["*.tif"],
    runCount: 1,
    lastRunAt: new Date("2025-01-01"),
    watcherCount: 1,
    watchersOnline: 1,
    createdAt: new Date("2024-01-01"),
    ...listBase,
  };
  const MOCK_GENERIC_INSTRUMENT = {
    id: "test-generic",
    displayName: "Test Generic",
    status: "active" as const,
    instrumentType: "generic",
    filePatterns: ["*.dat"],
    runCount: 0,
    lastRunAt: null,
    watcherCount: 0,
    watchersOnline: 0,
    createdAt: new Date("2024-01-01"),
    ...listBase,
    lastWatcherHeartbeatAt: null,
    watcher: null,
    connection: { state: "offline" as const, reason: "no_watcher" as const },
  };
  return {
    MOCK_INSTRUMENT: plateReaderInstrument,
    MOCK_GEL_DOC_INSTRUMENT: gelDocInstrument,
    MOCK_INSTRUMENT_DETAIL: {
      id: plateReaderInstrument.id,
      displayName: plateReaderInstrument.displayName,
      status: plateReaderInstrument.status,
      instrumentType: plateReaderInstrument.instrumentType,
      filePatterns: plateReaderInstrument.filePatterns,
      runCount: plateReaderInstrument.runCount,
      watcherCount: plateReaderInstrument.watcherCount,
      watchersOnline: plateReaderInstrument.watchersOnline,
      createdAt: plateReaderInstrument.createdAt,
      ...detailBase,
    },
    MOCK_GEL_DOC_INSTRUMENT_DETAIL: {
      id: gelDocInstrument.id,
      displayName: gelDocInstrument.displayName,
      status: gelDocInstrument.status,
      instrumentType: gelDocInstrument.instrumentType,
      filePatterns: gelDocInstrument.filePatterns,
      runCount: gelDocInstrument.runCount,
      watcherCount: gelDocInstrument.watcherCount,
      watchersOnline: gelDocInstrument.watchersOnline,
      createdAt: gelDocInstrument.createdAt,
      ...detailBase,
    },
    MOCK_GENERIC_INSTRUMENT_DETAIL: {
      id: MOCK_GENERIC_INSTRUMENT.id,
      displayName: MOCK_GENERIC_INSTRUMENT.displayName,
      status: MOCK_GENERIC_INSTRUMENT.status,
      instrumentType: MOCK_GENERIC_INSTRUMENT.instrumentType,
      filePatterns: MOCK_GENERIC_INSTRUMENT.filePatterns,
      runCount: MOCK_GENERIC_INSTRUMENT.runCount,
      watcherCount: MOCK_GENERIC_INSTRUMENT.watcherCount,
      watchersOnline: MOCK_GENERIC_INSTRUMENT.watchersOnline,
      createdAt: MOCK_GENERIC_INSTRUMENT.createdAt,
      ...detailBase,
      activeWatcherId: null,
      activeWatcherHostname: null,
      lastWatcherHeartbeatAt: null,
      watcher: null,
      connection: { state: "offline" as const, reason: "no_watcher" as const },
    },
    MOCK_FILE: {
      id: 42,
      instrumentRunId: runUuid1,
      filename: "data.csv",
      relativePath: "data.csv",
      status: "completed",
      s3Bucket: "test-bucket",
      s3Key: "path/to/data.csv",
      contentType: "text/csv",
      sizeBytes: 1234,
      category: "raw",
      metadata: {},
      errorMessage: null,
      uploadFailureReason: null,
      uploadFailedAt: null,
      uploadRequestedBy: null,
      autoUploadExpectedAt: null,
      detectedAt: null,
      uploadRequestedAt: null,
      uploadedAt: new Date("2025-01-01T00:00:00Z"),
      processedAt: new Date("2025-01-01T00:00:00Z"),
      processingStartedAt: null,
      queuedAt: null,
      fileCreatedAt: null,
      createdAt: new Date("2025-01-01T00:00:00Z"),
      deletedAt: null,
      deletedBy: null,
      deletedByToken: null,
    },
    MOCK_RUN_LIST_ROW: runListRow,
    mockRunDetail: buildRunDetail,
    MOCK_RUN_UUID_1: runUuid1,
    MOCK_RUN_UUID_2: runUuid2,
  };
});

vi.mock("@/lib/api/instruments", () => ({
  // The generic instrument is intentionally omitted from the list so we can
  // assert that non-filterable types are filtered out of the filter-options
  // resource template list.
  getInstrumentListWithCounts: vi
    .fn()
    .mockResolvedValue([MOCK_INSTRUMENT, MOCK_GEL_DOC_INSTRUMENT]),
  getInstrumentById: vi.fn().mockImplementation((id: string) => {
    if (id === "test-plate-reader") {
      return MOCK_INSTRUMENT_DETAIL;
    }
    if (id === "test-gel-doc") {
      return MOCK_GEL_DOC_INSTRUMENT_DETAIL;
    }
    if (id === "test-generic") {
      return MOCK_GENERIC_INSTRUMENT_DETAIL;
    }
    return null;
  }),
}));

vi.mock("@/lib/api/instrument-runs", () => ({
  buildRunListQuery: vi.fn().mockResolvedValue({
    data: [
      MOCK_RUN_LIST_ROW,
      { ...MOCK_RUN_LIST_ROW, id: MOCK_RUN_UUID_2, run_id: "run-2" },
    ],
    pagination: { page: 1, per_page: 50, total: 2, total_pages: 1 },
  }),
  lookupRunByNaturalKey: vi
    .fn()
    .mockImplementation((_instId: string, runId: string) => {
      if (runId === "run-1") {
        return mockRunDetail(_instId, runId, MOCK_RUN_UUID_1);
      }
      if (runId === "run-2") {
        return mockRunDetail(_instId, runId, MOCK_RUN_UUID_2);
      }
      return null;
    }),
  normalizeRunId: (runId: string) => runId.trim(),
  lookupRunUuidsByNaturalKeys: vi
    .fn()
    .mockImplementation((_instId: string, runIds: string[]) => {
      const map = new Map<string, string>();
      for (const runId of runIds) {
        if (runId === "run-1") {
          map.set(runId, MOCK_RUN_UUID_1);
        }
        if (runId === "run-2") {
          map.set(runId, MOCK_RUN_UUID_2);
        }
      }
      return map;
    }),
  getRunFilesPage: vi.fn().mockResolvedValue({
    data: [],
    pagination: { page: 1, per_page: 50, total: 0, total_pages: 0 },
  }),
  getInstrumentFilterOptions: vi
    .fn()
    .mockImplementation((instrumentType: string) => {
      if (instrumentType === "plate_reader") {
        return {
          kind: "plate_reader",
          options: {
            wavelengths: ["450"],
            measurementModes: ["Absorbance"],
            measurementTypes: ["Endpoint"],
          },
        };
      }
      if (instrumentType === "gel_doc") {
        return {
          kind: "gel_doc",
          options: {
            captureTypes: ["Chemi"],
            imagingModes: ["Single"],
            wavelengths: ["520"],
            colors: ["Green"],
          },
        };
      }
      if (instrumentType === "qpcr") {
        return {
          kind: "qpcr",
          options: { dyeChannels: ["SYBR"] },
        };
      }
      return { kind: "default" };
    }),
  getAttributionsByRunIds: vi.fn().mockResolvedValue(new Map()),
  getRanByFilterOptions: vi
    .fn()
    .mockResolvedValue([{ userId: "u-1", displayName: "Alice" }]),
  getRunReportFiles: vi.fn().mockResolvedValue([]),
  getAuntyPlateData: vi.fn().mockResolvedValue(null),
}));

// The write-tool happy path goes through the raw Drizzle client. Stub out
// the chainable methods that `claim_run` / `unclaim_run` use so the tools
// can be invoked without a real database. A real end-to-end write test
// lives in the HTTP integration suite.
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => Promise.resolve(),
      }),
    }),
    delete: () => ({
      where: () => Promise.resolve(),
    }),
  },
}));

vi.mock("@/lib/api/dashboard", () => ({
  getInstrumentSummaries: vi.fn().mockResolvedValue([]),
  getInstruments: vi.fn().mockResolvedValue([
    {
      id: "test-plate-reader",
      displayName: "Test Plate Reader",
      status: "active",
    },
    {
      id: "test-gel-doc",
      displayName: "Test Gel Doc",
      status: "active",
    },
  ]),
  getUserById: vi.fn().mockImplementation(async (id: string) =>
    id === "user-from-auth"
      ? {
          id: "user-from-auth",
          name: "Test User",
          email: "test@example.com",
          image: null,
          isAdmin: false,
        }
      : null
  ),
}));

vi.mock("@/lib/api/search", () => ({
  globalSearch: vi.fn().mockResolvedValue({
    runs: [],
    lab_notebooks: [],
    files: [],
    instruments: [],
    users: [],
    comments: [],
    counts: {
      runs: 0,
      lab_notebooks: 0,
      files: 0,
      instruments: 0,
      users: 0,
      comments: 0,
      total: 0,
    },
  }),
}));

vi.mock("@/lib/api/watchers", () => ({
  getWatcherList: vi.fn().mockResolvedValue([
    {
      id: "watcher-1",
      instrumentId: "test-plate-reader",
      instrumentDisplayName: "Test Plate Reader",
      hostname: "bench-pc",
      watcherVersion: "1.0.0",
      effectiveStatus: "watching",
      statusReason: null,
      configRevision: null,
      appliedConfigRevision: null,
      configRevisionStatus: null,
      pcEditAwaitingRestart: false,
      lastHeartbeatAt: new Date("2025-01-01T12:00:00Z"),
      createdAt: new Date("2024-01-01T00:00:00Z"),
      deletedAt: null,
    },
  ]),
  getWatcherById: vi.fn().mockImplementation((id: string) => {
    if (id !== "watcher-1") {
      return null;
    }
    return {
      id: "watcher-1",
      instrumentId: "test-plate-reader",
      instrumentDisplayName: "Test Plate Reader",
      hostname: "bench-pc",
      watcherVersion: "1.0.0",
      effectiveStatus: "watching",
      statusReason: null,
      configRevision: null,
      appliedConfigRevision: null,
      configRevisionStatus: null,
      pcEditAwaitingRestart: false,
      lastHeartbeatAt: new Date("2025-01-01T12:00:00Z"),
      createdAt: new Date("2024-01-01T00:00:00Z"),
      deletedAt: null,
      osInfo: "linux",
      configYaml: "watch: true\n",
      configChecksum: "abc123",
      updatedAt: new Date("2025-01-01T00:00:00Z"),
      deregisteredBy: null,
    };
  }),
  getWatcherEvents: vi.fn().mockResolvedValue({
    rows: [
      {
        id: 1,
        eventType: "file_uploaded",
        message: "uploaded data.csv",
        details: { filename: "data.csv" },
        timestamp: new Date("2025-01-01T12:00:00Z"),
      },
    ],
    total: 1,
  }),
  getWatcherHeartbeats: vi.fn().mockResolvedValue({
    rows: [
      {
        id: 1,
        timestamp: new Date("2025-01-01T12:00:00Z"),
        status: "watching",
        uploadMode: "auto",
        filesUploadedSinceLast: 2,
        runsReportedSinceLast: 1,
        errorsSinceLast: 0,
        uptimeSeconds: 3600,
      },
    ],
    total: 1,
  }),
}));

vi.mock("@/lib/api/run-reports", () => ({
  buildRunReport: vi.fn().mockResolvedValue({
    ok: true,
    instrumentId: "test-plate-reader",
    runId: "run-1",
    instrumentType: "plate_reader",
    metadata: {},
    fileCounts: { completed: 1 },
    processedCsv: {
      rowCount: 1,
      columns: ["Well", "Value"],
      sampleRows: [{ Well: "A1", Value: "0.1" }],
      sampleRowLimit: 20,
      truncated: false,
    },
    images: [],
    reportFiles: [],
    failureSummary: { byStatus: { completed: 1 }, failed: [], totalFiles: 1 },
  }),
  getRunFailureSummary: vi.fn().mockResolvedValue({
    byStatus: { completed: 1 },
    failed: [],
    totalFiles: 1,
  }),
}));

vi.mock("@/lib/api/report-items", () => ({
  getReportItemsPage: vi.fn().mockResolvedValue({
    data: [{ id: 42, filename: "data.csv" }],
    pagination: { limit: 50, offset: 0, total: 1 },
  }),
}));

vi.mock("@/lib/api/files", () => ({
  getActiveFileById: vi
    .fn()
    .mockImplementation(async (id: number) => (id === 42 ? MOCK_FILE : null)),
  // File 43 is file 42 after a token deleted it.
  getFileById: vi.fn().mockImplementation((id: number) => {
    if (id === 42) {
      return MOCK_FILE;
    }
    if (id === 43) {
      return {
        ...MOCK_FILE,
        id: 43,
        deletedAt: new Date("2025-01-02T00:00:00Z"),
        deletedByToken: "token-1",
      };
    }
    return null;
  }),
  getActiveFilesByIds: vi
    .fn()
    .mockImplementation(async (ids: number[]) =>
      ids.includes(42) ? [MOCK_FILE] : []
    ),
  findActiveFileBySuffix: vi.fn().mockResolvedValue(null),
  lookupFileForDownload: vi.fn().mockImplementation((id: number) => {
    if (id === 42) {
      return {
        ok: true,
        category: MOCK_FILE.category,
        contentType: MOCK_FILE.contentType,
        filename: MOCK_FILE.filename,
        runUuid: MOCK_FILE.instrumentRunId,
        s3Bucket: MOCK_FILE.s3Bucket,
        s3Key: MOCK_FILE.s3Key,
      };
    }
    if (id === 99) {
      return { ok: false, reason: "not_uploaded" };
    }
    return { ok: false, reason: "not_found" };
  }),
}));

// `dismiss_file` goes through `deleteFiles`, which locks rows in a transaction.
vi.mock("@/lib/api/file-deletion", () => ({
  deleteFiles: vi.fn().mockImplementation((ids: number[]) => ({
    results: ids.map((id) =>
      id === 1
        ? {
            ok: true,
            id,
            filename: "a.txt",
            deletedAt: new Date(),
            deletedBy: null,
            deletedByToken: null,
            alreadyApplied: false,
          }
        : {
            ok: false,
            id,
            status: 409,
            code: "CONFLICT",
            message: `Cannot delete 'b.txt' while it is processing. Wait for processing to finish.`,
          }
    ),
    linked: [],
  })),
}));

// `delete_files` and `restore_files` look up the run and its files, then call
// `deleteFiles` and `restoreFiles` (the integration suite runs that for real).
// These answer for the run `run-1`. File 1 is done, file 2 is refused, file 3 was
// already done by a token, and any other ID is not found.
vi.mock("@/lib/api/file-batch", () => {
  type FileOutcome = Record<string, unknown> & {
    ok: boolean;
    alreadyApplied?: boolean;
  };
  const at = new Date("2025-01-01T00:00:00Z");
  const missingRun = (input: { instrumentId: string; runId: string }) => ({
    ok: false,
    status: 404,
    code: "NOT_FOUND",
    message: `Run '${input.runId}' not found for instrument '${input.instrumentId}'`,
  });
  const notFound = (id: number) => ({
    ok: false,
    id,
    status: 404,
    code: "NOT_FOUND",
    message: `File '${id}' not found`,
  });
  return {
    deleteRunFiles: vi
      .fn()
      .mockImplementation(
        (input: {
          fileIds: number[];
          includeLinked: boolean;
          instrumentId: string;
          runId: string;
        }) => {
          if (input.runId !== "run-1") {
            return missingRun(input);
          }
          const results: FileOutcome[] = input.fileIds.map((id) => {
            if (id === 1) {
              return {
                ok: true,
                id,
                filename: "a.txt",
                deletedAt: at,
                deletedBy: "user-1",
                deletedByToken: null,
                alreadyApplied: false,
              };
            }
            if (id === 3) {
              return {
                ok: true,
                id,
                filename: "c.txt",
                deletedAt: at,
                deletedBy: null,
                deletedByToken: { id: "token-1", name: "Lab script" },
                alreadyApplied: true,
              };
            }
            if (id === 2) {
              return {
                ok: false,
                id,
                filename: "b.txt",
                status: 409,
                code: "CONFLICT",
                message:
                  "Cannot delete 'b.txt' while it is processing. Wait for processing to finish.",
                details: { reason: "file_processing", status: "processing" },
              };
            }
            return notFound(id);
          });
          return {
            ok: true,
            instrumentId: input.instrumentId,
            runId: input.runId,
            results,
            linked: input.includeLinked
              ? [
                  {
                    id: 10,
                    filename: "a.mp4",
                    relation: "video",
                    deletedAt: at,
                  },
                ]
              : [],
            counts: {
              deleted: results.filter((r) => r.ok && !r.alreadyApplied).length,
              alreadyDeleted: results.filter((r) => r.ok && r.alreadyApplied)
                .length,
              failed: results.filter((r) => !r.ok).length,
            },
          };
        }
      ),
    restoreRunFiles: vi
      .fn()
      .mockImplementation(
        (input: {
          fileIds: number[];
          includeLinked: boolean;
          instrumentId: string;
          runId: string;
        }) => {
          if (input.runId !== "run-1") {
            return missingRun(input);
          }
          const results: FileOutcome[] = input.fileIds.map((id) => {
            if (id === 1) {
              return { ok: true, id, filename: "a.txt", alreadyApplied: false };
            }
            if (id === 2) {
              return {
                ok: false,
                id,
                filename: "b.txt",
                status: 409,
                code: "CONFLICT",
                message:
                  "Cannot restore 'b.txt': another file in this run now uses its name or path. File 7 ('b.txt') uses it.",
                details: {
                  reason: "path_in_use",
                  held_by: { id: 7, filename: "b.txt", relative_path: "b.txt" },
                },
              };
            }
            return notFound(id);
          });
          return {
            ok: true,
            instrumentId: input.instrumentId,
            runId: input.runId,
            results,
            linked: input.includeLinked
              ? [
                  {
                    ok: true,
                    id: 10,
                    filename: "a.mp4",
                    alreadyApplied: false,
                    relation: "video",
                  },
                  {
                    ok: false,
                    id: 11,
                    filename: "a.jpg",
                    status: 409,
                    code: "CONFLICT",
                    message: "Cannot restore 'a.jpg'",
                    relation: "preview_image",
                  },
                ]
              : [],
            counts: {
              restored: results.filter((r) => r.ok && !r.alreadyApplied).length,
              alreadyRestored: results.filter((r) => r.ok && r.alreadyApplied)
                .length,
              failed: results.filter((r) => !r.ok).length,
            },
          };
        }
      ),
  };
});

// Names the token behind a file's `deletedByToken`, as the database would.
vi.mock("@/lib/api/file-deleters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/file-deleters")>()),
  loadTokenRefs: vi.fn().mockImplementation((ids: (string | null)[]) => {
    const found = new Map<string, { id: string; name: string }>();
    for (const id of ids) {
      if (id) {
        found.set(id, { id, name: "Lab script" });
      }
    }
    return found;
  }),
}));

// `prepareRunArchive` owns the cache-hit / build-kickoff branch on the
// MCP `get_run_archive` tool. The default mock returns a `ready`
// response so the happy-path test asserts on a presigned URL; the
// "building" branch has its own override later in the suite.
vi.mock("@/lib/api/run-archive", () => ({
  prepareRunArchive: vi.fn().mockResolvedValue({
    ok: true,
    status: "ready",
    downloadUrl: "https://s3.example.com/archive-signed-url",
    sizeBytes: 4096,
    filename: "run-1.zip",
    expiresInSeconds: 900,
    archiveBucket: "test-archives",
    archiveKey: "runs/test-plate-reader/run-1/abc.zip",
    runId: "run-1",
    unclaimed: true,
  }),
}));

// Claim status for `get_file_download_url`. `claimRuns` and `unclaimRuns`
// stay real and write through the stubbed Drizzle client above.
vi.mock("@/lib/api/run-attributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/run-attributions")>()),
  getRunClaimStatus: vi.fn().mockResolvedValue({
    instrumentId: "test-plate-reader",
    runId: "run-1",
    unclaimed: true,
  }),
}));

vi.mock("@/lib/api/file-reprocessing", () => ({
  reprocessFile: vi.fn().mockImplementation((id: number) => {
    if (id === 42) {
      return { ok: true, fileId: id, fileStatus: "processing" };
    }
    // The processing limit is reached, so the file waits in the queue.
    if (id === 43) {
      return { ok: true, fileId: id, fileStatus: "queued" };
    }
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: `File '${id}' not found`,
    };
  }),
  reprocessRun: vi.fn().mockResolvedValue({
    ok: true,
    instrumentId: "test-plate-reader",
    runId: "run-1",
    filesQueued: 1,
    filesFailed: 0,
  }),
  cancelQueuedFilesForRun: vi
    .fn()
    .mockImplementation((instrumentId: string, runId: string) => {
      if (runId === "run-1") {
        return { ok: true, instrumentId, runId, filesCancelled: 3 };
      }
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: `Run '${runId}' not found for instrument '${instrumentId}'`,
      };
    }),
}));

vi.mock("@/lib/api/run-lifecycle", () => ({
  softDeleteRun: vi.fn().mockResolvedValue({
    ok: true,
    id: "internal-1",
    instrumentId: "test-plate-reader",
    runId: "run-1",
    deletedAt: new Date("2025-01-01"),
    deletedBy: "user-from-auth",
    alreadyApplied: false,
  }),
  restoreRun: vi.fn().mockResolvedValue({
    ok: true,
    id: "internal-1",
    instrumentId: "test-plate-reader",
    runId: "run-1",
    deletedAt: null,
    alreadyApplied: false,
  }),
}));

vi.mock("@/lib/api/run-uploads", () => ({
  requestRunUploads: vi.fn().mockResolvedValue({
    ok: true,
    instrumentId: "test-plate-reader",
    runId: "run-1",
    filesQueued: 1,
    files: [{ id: 1, filename: "a.txt", uploadRequestedAt: new Date() }],
  }),
  requestAllRunUploads: vi.fn().mockResolvedValue({
    ok: true,
    instrumentId: "test-plate-reader",
    runId: "run-1",
    filesQueued: 2,
  }),
}));

vi.mock("@/lib/api/run-comments", () => ({
  listCommentsForRun: vi.fn().mockResolvedValue([]),
  createComment: vi.fn().mockResolvedValue({
    id: "c-1",
    body: "hi",
    created_at: new Date(),
    edited_at: null,
    user: { id: "u-1", displayName: "Alice", initials: "A", avatarUrl: null },
  }),
  createCommentAndNotify: vi.fn().mockResolvedValue({
    id: "c-1",
    body: "hi",
    created_at: new Date(),
    edited_at: null,
    user: { id: "u-1", displayName: "Alice", initials: "A", avatarUrl: null },
  }),
  getCommentForAuthorCheck: vi.fn().mockResolvedValue(null),
  getCommentForDeleteAuthorCheck: vi.fn().mockResolvedValue(null),
  updateComment: vi.fn().mockResolvedValue(null),
  softDeleteComment: vi.fn().mockResolvedValue(false),
  validateCommentBody: vi.fn().mockImplementation((body: unknown) => {
    if (typeof body !== "string" || body.trim().length === 0) {
      return { ok: false, message: "body must not be empty" };
    }
    return { ok: true, body };
  }),
}));

vi.mock("@/lib/api/notebooks", () => {
  const notebook = {
    id: "33333333-3333-4333-a333-333333333333",
    url: "https://example.com/eln/growth",
    urlKey: "example.com/eln/growth",
    name: "Growth curve method",
    description: null,
    owner: {
      userId: "u-1",
      displayName: "Alice",
      initials: "A",
      avatarUrl: null,
    },
    runCount: 2,
    instrumentCount: 1,
    lastRunAt: new Date("2025-01-01T00:00:00.000Z"),
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    createdBy: null,
    updatedAt: new Date("2025-01-01T00:00:00.000Z"),
    updatedBy: {
      kind: "token",
      token: { id: "t-1", name: "Lab script", revoked: false },
    },
    deletedAt: null,
    deletedBy: null,
  };
  return {
    ADD_RUN_OUTCOMES: [
      "added",
      "already_in_lab_notebook",
      "run_deleted",
      "limit_reached",
      "not_found",
    ],
    REMOVE_RUN_OUTCOMES: [
      "removed",
      "not_in_lab_notebook",
      "run_deleted",
      "not_found",
    ],
    listNotebooksForRun: vi.fn().mockResolvedValue([]),
    listNotebooks: vi.fn().mockResolvedValue({
      notebooks: [notebook],
      total: 1,
      page: 1,
      perPage: 20,
    }),
    getNotebook: vi
      .fn()
      .mockImplementation((id: string) =>
        id === notebook.id ? notebook : null
      ),
    createNotebook: vi.fn(),
    updateNotebook: vi.fn(),
    deleteNotebook: vi.fn(),
    restoreNotebook: vi.fn(),
    addRunsToNotebook: vi.fn(),
    removeRunsFromNotebook: vi.fn(),
  };
});

vi.mock("@/lib/api/notifications", () => ({
  notifyComment: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/s3", () => ({
  getPresignedDownloadUrl: vi
    .fn()
    .mockResolvedValue("https://s3.example.com/signed-url"),
  getS3ObjectStream: vi.fn().mockImplementation(async () => {
    const { Readable } = await import("node:stream");
    return Readable.from([Buffer.from("Well,Value\nA1,0.1\n")]);
  }),
  // Mirror the real export so consumers (e.g. `tools.ts`) that import
  // it for the response payload see a numeric value instead of
  // `undefined`. Tests that read `expiresInSeconds` off a tool result
  // assert `> 0`, so any positive number works here.
  PRESIGNED_DOWNLOAD_URL_EXPIRY_SECONDS: 15 * 60,
  s3BucketOrigin: (bucket: string) =>
    `https://${bucket}.s3.us-west-1.amazonaws.com`,
}));

// Outside production `trackEvent` drops events, so spy on it to see which
// download events the tools record.
const { trackEvent } = vi.hoisted(() => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/analytics/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics/track")>()),
  trackEvent: (...args: unknown[]) => trackEvent(...args),
}));

vi.mock("@/lib/mcp/client-name", () => ({
  mcpClientLabel: vi.fn().mockResolvedValue("Claude"),
}));

// ---------------------------------------------------------------------------
// Now import the registration functions (they'll pick up the mocked deps).
// ---------------------------------------------------------------------------

import {
  buildMcpCatalogDocument,
  MCP_PROMPT_DEFS,
  MCP_RESOURCE_DEFS,
  MCP_TOOL_DEFS,
} from "@/lib/mcp/catalog";
import { MCP_SERVER_INSTRUCTIONS } from "@/lib/mcp/instructions";
import { registerPrompts } from "@/lib/mcp/prompts";
import { registerResources } from "@/lib/mcp/resources";
import { registerTools } from "@/lib/mcp/tools";

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("MCP Protocol (in-memory)", () => {
  let client: Client;
  let mcpServer: McpServer;

  beforeEach(async () => {
    mcpServer = new McpServer(
      { name: "data-hub-test", version: "1.0.0" },
      {
        capabilities: { tools: {}, resources: {}, prompts: {} },
        instructions: MCP_SERVER_INSTRUCTIONS,
      }
    );
    registerTools(mcpServer);
    registerResources(mcpServer);
    registerPrompts(mcpServer);

    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      client.connect(clientTransport),
      mcpServer.connect(serverTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await mcpServer.close();
  });

  // ---- Tool registration --------------------------------------------------

  const EXPECTED_TOOLS = MCP_TOOL_DEFS.map((t) => t.name);

  const WRITE_TOOLS = new Set([
    "reprocess_file",
    "claim_run",
    "claim_runs",
    "unclaim_run",
    "add_run_comment",
    "edit_run_comment",
    "delete_run_comment",
    "reprocess_run",
    "cancel_queued_files",
    "delete_run",
    "restore_run",
    "request_run_upload",
    "request_run_upload_all",
    "delete_files",
    "restore_files",
    "dismiss_file",
    "send_feedback",
    "update_watcher_config",
    "create_lab_notebook",
    "update_lab_notebook",
    "delete_lab_notebook",
    "restore_lab_notebook",
    "add_runs_to_lab_notebook",
    "remove_runs_from_lab_notebook",
  ]);

  it("registers all expected tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...EXPECTED_TOOLS]));
    expect(names).toHaveLength(EXPECTED_TOOLS.length);
  });

  it("registered tool names match the MCP catalog document", async () => {
    const { tools } = await client.listTools();
    const live = new Set(tools.map((t) => t.name));
    const catalog = new Set(MCP_TOOL_DEFS.map((t) => t.name));
    const document = new Set(
      buildMcpCatalogDocument().tools.map((t) => t.name)
    );
    expect(live).toEqual(catalog);
    expect(document).toEqual(catalog);
  });

  it("registered prompt names match the MCP catalog document", async () => {
    const { prompts } = await client.listPrompts();
    const live = new Set(prompts.map((p) => p.name));
    const catalog = new Set(MCP_PROMPT_DEFS.map((p) => p.name));
    const document = new Set(
      buildMcpCatalogDocument().prompts.map((p) => p.name)
    );
    expect(live).toEqual(catalog);
    expect(document).toEqual(catalog);
  });

  it("registered resource names match the MCP catalog document", async () => {
    const { resources } = await client.listResources();
    const { resourceTemplates } = await client.listResourceTemplates();
    const document = buildMcpCatalogDocument();

    const catalogStatic = MCP_RESOURCE_DEFS.filter((r) => r.kind === "static");
    const catalogTemplates = MCP_RESOURCE_DEFS.filter(
      (r) => r.kind === "template"
    );

    const liveStaticNames = new Set(
      resources
        .filter((r) => catalogStatic.some((c) => c.uri === r.uri))
        .map((r) => r.name)
    );
    expect(liveStaticNames).toEqual(new Set(catalogStatic.map((r) => r.name)));
    expect(
      new Set(document.resources.filter((r) => r.uri).map((r) => r.name))
    ).toEqual(new Set(catalogStatic.map((r) => r.name)));

    const liveTemplateNames = new Set(resourceTemplates.map((r) => r.name));
    expect(liveTemplateNames).toEqual(
      new Set(catalogTemplates.map((r) => r.name))
    );
    expect(
      new Set(
        document.resources.filter((r) => r.uriTemplate).map((r) => r.name)
      )
    ).toEqual(new Set(catalogTemplates.map((r) => r.name)));
  });

  it("every tool has a non-empty description", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.description, `${tool.name} missing description`).toBeTruthy();
    }
  });

  it("read-only tools are annotated as such; write tools are not", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      if (WRITE_TOOLS.has(tool.name)) {
        expect(
          tool.annotations?.readOnlyHint,
          `${tool.name} should not be read-only`
        ).toBe(false);
      } else {
        expect(
          tool.annotations?.readOnlyHint,
          `${tool.name} not read-only`
        ).toBe(true);
      }
    }
  });

  it("tools that require params declare them in inputSchema", async () => {
    const { tools } = await client.listTools();
    const getInstrument = tools.find((t) => t.name === "get_instrument");
    expect(getInstrument?.inputSchema.properties).toHaveProperty(
      "instrumentId"
    );

    const getRun = tools.find((t) => t.name === "get_run");
    expect(getRun?.inputSchema.properties).toHaveProperty("instrumentId");
    expect(getRun?.inputSchema.properties).toHaveProperty("runId");
    expect(getRun?.inputSchema.properties).toHaveProperty("include");

    const getFile = tools.find((t) => t.name === "get_file");
    expect(getFile?.inputSchema.properties).toHaveProperty("fileId");

    const reprocess = tools.find((t) => t.name === "reprocess_file");
    expect(reprocess?.inputSchema.properties).toHaveProperty("fileId");

    const heartbeats = tools.find((t) => t.name === "get_watcher_heartbeats");
    expect(heartbeats?.inputSchema.properties).toHaveProperty("watcherId");

    // Attribution tools intentionally do NOT expose a `userId` argument — the
    // authenticated user is pulled from `authInfo.extra.userId` on the server
    // so the wire API has no spoofable slot.
    const claimRun = tools.find((t) => t.name === "claim_run");
    expect(claimRun?.inputSchema.properties).toHaveProperty("instrumentId");
    expect(claimRun?.inputSchema.properties).toHaveProperty("runId");
    expect(claimRun?.inputSchema.properties).not.toHaveProperty("userId");

    const unclaimRun = tools.find((t) => t.name === "unclaim_run");
    expect(unclaimRun?.inputSchema.properties).toHaveProperty("instrumentId");
    expect(unclaimRun?.inputSchema.properties).toHaveProperty("runId");
    expect(unclaimRun?.inputSchema.properties).not.toHaveProperty("userId");

    const listAttributors = tools.find(
      (t) => t.name === "list_run_attributors"
    );
    expect(listAttributors?.inputSchema.properties).toHaveProperty(
      "instrumentId"
    );

    // search_runs gained a `ranBy` filter alongside the new attribution tools,
    // plus instrument-type metadata filters used by the UI run tables.
    const searchRuns = tools.find((t) => t.name === "search_runs");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("ranBy");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("captureType");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("dyeChannel");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("hinaChannel");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("dpi");
    expect(searchRuns?.inputSchema.properties).toHaveProperty(
      "auntyExperimentType"
    );
    expect(searchRuns?.inputSchema.properties).toHaveProperty("hasLabNotebook");
    expect(searchRuns?.inputSchema.properties).toHaveProperty("labNotebookId");
    expect(searchRuns?.inputSchema.properties).not.toHaveProperty(
      "notebookLinkName"
    );

    // Notebook writes act as the signed-in user, so none takes a user id.
    // ownerId names who the notebook belongs to, not who is writing.
    for (const name of [
      "create_lab_notebook",
      "update_lab_notebook",
      "delete_lab_notebook",
      "restore_lab_notebook",
      "add_runs_to_lab_notebook",
      "remove_runs_from_lab_notebook",
    ]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.inputSchema.properties, name).not.toHaveProperty("userId");
    }

    const globalSearch = tools.find((t) => t.name === "global_search");
    expect(globalSearch?.inputSchema.properties).toHaveProperty("query");
    expect(globalSearch?.inputSchema.properties?.scope).toMatchObject({
      enum: expect.arrayContaining(["lab_notebooks"]),
    });
  });

  it("every registered tool advertises outputSchema", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(52);
    for (const tool of tools) {
      const schema = tool.outputSchema as
        | { type?: string; oneOf?: unknown; anyOf?: unknown }
        | undefined;
      expect(
        (schema?.type !== null && schema?.type !== undefined) ||
          (schema?.oneOf !== null && schema?.oneOf !== undefined) ||
          (schema?.anyOf !== null && schema?.anyOf !== undefined),
        `${tool.name} missing outputSchema`
      ).toBe(true);
    }
  });

  it("catalog outputSchema matches tools/list", async () => {
    const doc = buildMcpCatalogDocument();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const catalog = doc.tools.find((t) => t.name === tool.name);
      expect(catalog?.outputSchema, `${tool.name} catalog mismatch`).toEqual(
        tool.outputSchema
      );
    }
  });

  it("claim_run is annotated as write / non-destructive / idempotent", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "claim_run");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(tool?.annotations?.idempotentHint).toBe(true);
  });

  it("claim_runs is annotated as write / non-destructive / idempotent", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "claim_runs");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(tool?.annotations?.idempotentHint).toBe(true);
  });

  it("unclaim_run is annotated as write / destructive / idempotent", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "unclaim_run");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(true);
    expect(tool?.annotations?.idempotentHint).toBe(true);
  });

  it("request_run_upload tools are annotated as write / non-destructive / idempotent", async () => {
    const { tools } = await client.listTools();
    for (const name of ["request_run_upload", "request_run_upload_all"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint, `${name} not read-only`).toBe(
        false
      );
      expect(
        tool?.annotations?.destructiveHint,
        `${name} non-destructive`
      ).toBe(false);
      expect(tool?.annotations?.idempotentHint, `${name} idempotent`).toBe(
        true
      );
    }
  });

  it("soft-delete / restore / dismiss tools are annotated idempotent", async () => {
    const { tools } = await client.listTools();
    for (const name of [
      "delete_run",
      "restore_run",
      "dismiss_file",
      "delete_files",
      "restore_files",
    ]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint, `${name} not read-only`).toBe(
        false
      );
      expect(tool?.annotations?.idempotentHint, `${name} idempotent`).toBe(
        true
      );
    }
  });

  it("delete_files and restore_files are annotated destructive, so clients confirm them", async () => {
    const { tools } = await client.listTools();
    for (const name of ["delete_files", "restore_files"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.destructiveHint, `${name} destructive`).toBe(
        true
      );
    }
  });

  // ---- Tool execution (happy path) ----------------------------------------

  function parseText(content: unknown): unknown {
    const text = (content as Array<{ type: string; text: string }>)[0]?.text;
    return JSON.parse(text ?? "");
  }

  function expectStructuredMatchesText(result: {
    content: unknown;
    structuredContent?: unknown;
  }) {
    // All tools return object roots so content text and structuredContent match.
    expect(result.structuredContent).toEqual(parseText(result.content));
  }

  it("list_instruments returns JSON text content", async () => {
    const result = await client.callTool({
      name: "list_instruments",
      arguments: {},
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      instruments: unknown[];
    };
    expect(parsed.instruments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "test-plate-reader" }),
      ])
    );
    expect(result.structuredContent).toEqual(parsed);
  });

  it("get_instrument returns instrument detail", async () => {
    const result = await client.callTool({
      name: "get_instrument",
      arguments: { instrumentId: "test-plate-reader" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as { id: string };
    expect(parsed.id).toBe("test-plate-reader");
    expect(result.structuredContent).toEqual(parsed);
  });

  it("search_runs returns paginated results", async () => {
    const result = await client.callTool({
      name: "search_runs",
      arguments: { page: 1, perPage: 10 },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content);
    expect(parsed).toHaveProperty("data");
    expect(parsed).toHaveProperty("pagination");
    expectStructuredMatchesText(result);
  });

  it("search_runs rejects invalid metadata filters with allowed values", async () => {
    const result = await client.callTool({
      name: "search_runs",
      arguments: {
        instrumentId: "test-plate-reader",
        wavelength: "999",
      },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]
      ?.text;
    expect(text).toContain("Invalid wavelength");
    expect(text).toContain("450");
    expect(text).toContain("filter-options");
  });

  it("search_runs forwards gel-doc and qPCR metadata filters", async () => {
    const { buildRunListQuery } = await import("@/lib/api/instrument-runs");
    await client.callTool({
      name: "search_runs",
      arguments: {
        captureType: "Chemi",
        gelWavelength: "520",
        dyeChannel: "SYBR",
      },
    });
    expect(buildRunListQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        captureType: "Chemi",
        gelWavelength: "520",
        dyeChannel: "SYBR",
      })
    );
  });

  it("search_runs forwards Aunty metadata filters", async () => {
    const { buildRunListQuery } = await import("@/lib/api/instrument-runs");
    await client.callTool({
      name: "search_runs",
      arguments: {
        auntyExperimentType: "thermal_ramp",
        auntyAnalysisMode: "BCM",
        auntyTemperature: "25|95",
        auntyRampRate: "1",
      },
    });
    expect(buildRunListQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        auntyExperimentType: "thermal_ramp",
        auntyAnalysisMode: "BCM",
        auntyTemperature: "25|95",
        auntyRampRate: "1",
      })
    );
  });

  it("search_runs forwards the lab notebook filters", async () => {
    const { buildRunListQuery } = await import("@/lib/api/instrument-runs");
    vi.mocked(buildRunListQuery).mockClear();
    await client.callTool({
      name: "search_runs",
      arguments: {
        hasLabNotebook: true,
        labNotebookId: " 33333333-3333-4333-a333-333333333333 ",
      },
    });
    expect(buildRunListQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        hasNotebook: true,
        notebookId: "33333333-3333-4333-a333-333333333333",
      })
    );
  });

  it("search_runs ignores a blank labNotebookId", async () => {
    const { buildRunListQuery } = await import("@/lib/api/instrument-runs");
    vi.mocked(buildRunListQuery).mockClear();
    await client.callTool({
      name: "search_runs",
      arguments: { labNotebookId: "  " },
    });
    const filters = vi.mocked(buildRunListQuery).mock.calls[0]?.[0];
    expect(filters).toBeDefined();
    expect(filters).not.toHaveProperty("notebookId");
  });

  it('search_runs rejects ranBy="me" without auth', async () => {
    const result = await client.callTool({
      name: "search_runs",
      arguments: { ranBy: "me" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]
      ?.text;
    expect(text).toContain('ranBy="me"');
  });

  it("global_search returns grouped results", async () => {
    const result = await client.callTool({
      name: "global_search",
      arguments: { query: "plate" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      counts: { total: number };
    };
    expect(parsed).toHaveProperty("runs");
    expect(parsed).toHaveProperty("lab_notebooks");
    expect(parsed).toHaveProperty("files");
    expect(parsed).toHaveProperty("instruments");
    expect(parsed).toHaveProperty("users");
    expect(parsed).toHaveProperty("comments");
    expect(parsed.counts).toHaveProperty("total");
    expect(result.structuredContent).toEqual(parsed);
  });

  it("global_search rejects short queries", async () => {
    const result = await client.callTool({
      name: "global_search",
      arguments: { query: "a" },
    });
    expect(result.isError).toBe(true);
  });

  it("search_docs returns matching sections with links and excerpts", async () => {
    const result = await client.callTool({
      name: "search_docs",
      arguments: { query: "how do I revoke a token" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      results: Array<{
        page: string;
        section: string | null;
        excerpt: string;
        url: string | null;
      }>;
      pages?: unknown;
      hint?: string;
    };
    expect(result.structuredContent).toEqual(parsed);
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.results.length).toBeLessThanOrEqual(5);
    const revoke = parsed.results.find(
      (r) => r.page === "manage-tokens" && r.section === "revoke-a-token"
    );
    expect(revoke?.url).toMatch(/\/docs\/manage-tokens#revoke-a-token$/);
    expect(revoke?.excerpt).toBeTruthy();
    expect(parsed.pages).toBeUndefined();
    expect(parsed.hint).toBeUndefined();
  });

  it("search_docs flags results that don't answer the question", async () => {
    const result = await client.callTool({
      name: "search_docs",
      arguments: { query: "how do I export runs to Benchling" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      results: unknown[];
      pages?: unknown;
      hint?: string;
    };
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.pages).toBeUndefined();
    expect(parsed.hint).toContain("never mention 'Benchling'");
    expect(parsed.hint).toContain("search_changelog");
    expect(parsed.hint).toContain("send_feedback");
  });

  it("search_docs lists every docs page when nothing matches", async () => {
    const result = await client.callTool({
      name: "search_docs",
      arguments: { query: "zxqv plorgnak" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      results: unknown[];
      pages: Array<{ page: string; title: string; description: string }>;
      hint: string;
    };
    expect(parsed.results).toEqual([]);
    expect(parsed.pages.map((p) => p.page)).toContain("manage-tokens");
    expect(parsed.pages.length).toBeGreaterThan(20);
    expect(parsed.hint).toContain("search_changelog");
    expect(parsed.hint).toContain("send_feedback");
  });

  it("search_docs rejects short queries", async () => {
    const result = await client.callTool({
      name: "search_docs",
      arguments: { query: " a " },
    });
    expect(result.isError).toBe(true);
  });

  it("read_doc returns a whole page with its section IDs", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: { page: "manage-tokens" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      page: string;
      section: string | null;
      url: string;
      markdown: string;
      sections: Array<{ id: string }>;
    };
    expect(result.structuredContent).toEqual(parsed);
    expect(parsed.page).toBe("manage-tokens");
    expect(parsed.section).toBeNull();
    expect(parsed.url).toMatch(/\/docs\/manage-tokens$/);
    expect(parsed.markdown).toContain("## Revoke a token");
    expect(parsed.sections.map((s) => s.id)).toContain("revoke-a-token");
  });

  it("read_doc returns only the requested section", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: { page: "manage-tokens", section: "revoke-a-token" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      section: string;
      heading: string;
      url: string;
      markdown: string;
    };
    expect(parsed.section).toBe("revoke-a-token");
    expect(parsed.heading).toBe("Revoke a token");
    expect(parsed.url).toMatch(/\/docs\/manage-tokens#revoke-a-token$/);
    expect(parsed.markdown.startsWith("## Revoke a token")).toBe(true);
    expect(parsed.markdown).not.toContain("## Create a token");
  });

  it("read_doc accepts a docs URL with a fragment", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: {
        page: "https://datahub.example.com/docs/manage-tokens#revoke-a-token",
      },
    });
    expect(result.isError).toBeFalsy();
    expect((parseText(result.content) as { section: string }).section).toBe(
      "revoke-a-token"
    );
  });

  it("read_doc sends a changelog ID to search_changelog", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: { page: "changelog/2026-10-08-hina-large-image-previews" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("search_changelog");
  });

  it("read_doc names the pages it has when the page is unknown", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: { page: "manage-token" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("Closest: manage-tokens");
    expect(text).toContain("Docs pages:");
  });

  it("read_doc names the sections it has when the section is unknown", async () => {
    const result = await client.callTool({
      name: "read_doc",
      arguments: { page: "manage-tokens", section: "rotate" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("revoke-a-token");
  });

  describe("search_changelog", () => {
    interface ChangelogResult {
      entries: Array<{
        id: string;
        title: string;
        date: string;
        markdown: string;
        url: string;
        docsUrl: string | null;
      }>;
      hint?: string;
      total: number;
    }

    async function searchChangelog(args: Record<string, unknown>) {
      const result = await client.callTool({
        name: "search_changelog",
        arguments: args,
      });
      return {
        result,
        text: (result.content as Array<{ text: string }>)[0]?.text ?? "",
      };
    }

    async function listEntries(args: Record<string, unknown>) {
      const { result } = await searchChangelog(args);
      expect(result.isError).toBeFalsy();
      return parseText(result.content) as ChangelogResult;
    }

    it("lists entries newest first when no query is given", async () => {
      const parsed = await listEntries({ limit: 5 });
      expect(parsed.entries).toHaveLength(5);
      expect(parsed.total).toBeGreaterThan(5);
      const dates = parsed.entries.map((entry) => entry.date);
      expect(dates).toEqual([...dates].sort().reverse());
      expect(parsed.hint).toBeUndefined();
    });

    it("returns the same payload as text and structured content", async () => {
      const { result } = await searchChangelog({ limit: 2 });
      expect(result.structuredContent).toEqual(parseText(result.content));
    });

    it("links each entry to the changelog window, with its docs link apart", async () => {
      const parsed = await listEntries({
        query: "Hina large image preview smaller",
        limit: 3,
      });
      const hina = parsed.entries.find(
        (entry) => entry.id === "2026-10-08-hina-large-image-previews"
      );
      expect(hina?.url).toMatch(
        /\/\?changelog=2026-10-08-hina-large-image-previews$/
      );
      expect(hina?.docsUrl).toContain("/docs/instrument-preprocessing");
      expect(hina?.markdown).toContain("Hina");
      expect(hina?.markdown).not.toContain(hina?.title ?? "never");
    });

    it("keeps only entries inside the dates, both ends included", async () => {
      const all = await listEntries({ limit: 50 });
      const days = [...new Set(all.entries.map((entry) => entry.date))];
      const to = days[1] ?? "";
      const from = days[3] ?? "";
      const parsed = await listEntries({
        dateFrom: from,
        dateTo: to,
        limit: 50,
      });

      const expected = all.entries.filter(
        (entry) => entry.date >= from && entry.date <= to
      );
      expect(parsed.entries.map((entry) => entry.id)).toEqual(
        expected.map((entry) => entry.id)
      );
      expect(parsed.total).toBe(expected.length);
      const returned = new Set(parsed.entries.map((entry) => entry.date));
      expect(returned.has(from)).toBe(true);
      expect(returned.has(to)).toBe(true);
    });

    it("applies the dates to a query too", async () => {
      const everywhere = await listEntries({
        query: "Linear feedback",
        limit: 50,
      });
      const day = everywhere.entries[0]?.date ?? "";
      const parsed = await listEntries({
        query: "Linear feedback",
        dateFrom: day,
        dateTo: day,
        limit: 50,
      });
      expect(parsed.entries.length).toBeGreaterThan(0);
      expect(parsed.entries.every((entry) => entry.date === day)).toBe(true);
      expect(parsed.total).toBe(parsed.entries.length);
    });

    it("reports how many entries matched when the limit cuts the list", async () => {
      const parsed = await listEntries({ limit: 1 });
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.total).toBeGreaterThan(1);
    });

    it("rejects dates that are not real days, and ranges that run backwards", async () => {
      const impossible = await searchChangelog({ dateFrom: "2026-13-01" });
      expect(impossible.result.isError).toBe(true);
      expect(impossible.text).toContain("dateFrom");

      const words = await searchChangelog({ dateTo: "last week" });
      expect(words.result.isError).toBe(true);
      expect(words.text).toContain("YYYY-MM-DD");

      const backwards = await searchChangelog({
        dateFrom: "2026-10-09",
        dateTo: "2026-10-01",
      });
      expect(backwards.result.isError).toBe(true);
      expect(backwards.text).toContain("after");
    });

    it("rejects a one-letter query", async () => {
      const short = await searchChangelog({ query: " a " });
      expect(short.result.isError).toBe(true);
      expect(short.text).toContain("Leave it out");
    });

    it("says when the dates hold no entries, and where the changelog runs", async () => {
      const parsed = await listEntries({ dateFrom: "2099-01-01" });
      expect(parsed.entries).toEqual([]);
      expect(parsed.total).toBe(0);
      expect(parsed.hint).toContain("on or after 2099-01-01");
      expect(parsed.hint).toMatch(
        /runs from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/
      );
    });

    it("flags a question no entry clearly answers, without offering feedback", async () => {
      const parsed = await listEntries({
        query: "how do I export runs to Benchling",
      });
      expect(parsed.hint).toContain("never mentions 'Benchling'");
      expect(parsed.hint).toContain("changelog starts on");
      expect(parsed.hint).not.toContain("send_feedback");
    });

    it("points a query that matches nothing at the date filters", async () => {
      const parsed = await listEntries({ query: "zxqv plorgnak" });
      expect(parsed.entries).toEqual([]);
      expect(parsed.hint).toContain("dateFrom and dateTo");
    });
  });

  it("get_me errors without auth on the in-memory transport", async () => {
    const result = await client.callTool({
      name: "get_me",
      arguments: {},
    });
    expect(result.isError).toBe(true);
  });

  it("get_system_status returns data", async () => {
    const result = await client.callTool({
      name: "get_system_status",
      arguments: {},
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      instruments: unknown[];
    };
    expect(Array.isArray(parsed.instruments)).toBe(true);
    expect(result.structuredContent).toEqual(parsed);
  });

  it("list_watchers returns data", async () => {
    const result = await client.callTool({
      name: "list_watchers",
      arguments: {},
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      watchers: Array<{ id: string }>;
    };
    expect(parsed.watchers).toEqual([
      expect.objectContaining({ id: "watcher-1", effectiveStatus: "watching" }),
    ]);
  });

  it("get_watcher returns watcher detail", async () => {
    const result = await client.callTool({
      name: "get_watcher",
      arguments: { watcherId: "watcher-1" },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      id: string;
      configYaml: string | null;
    };
    expect(parsed.id).toBe("watcher-1");
    expect(parsed.configYaml).toContain("watch:");
  });

  it("update_watcher_config refuses a caller it can't confirm is an admin", async () => {
    // The in-memory transport carries no auth identity, so the admin check
    // can't pass and nothing is written.
    const result = await client.callTool({
      name: "update_watcher_config",
      arguments: {
        watcherId: "watcher-1",
        baseRevision: null,
        settings: { upload_mode: "manual" },
      },
    });
    expect(result.isError).toBe(true);
    const [first] = result.content as Array<{ type: string; text: string }>;
    expect(first?.text).toMatch(/Authenticated user/);
  });

  it("list_watcher_events returns paginated events", async () => {
    const result = await client.callTool({
      name: "list_watcher_events",
      arguments: { watcherId: "watcher-1", hours: 6 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      watcherId: string;
      lookbackHours: number;
      total: number;
      rows: unknown[];
    };
    expect(parsed.watcherId).toBe("watcher-1");
    expect(parsed.lookbackHours).toBe(6);
    expect(parsed.total).toBe(1);
    expect(parsed.rows).toHaveLength(1);
  });

  it("get_file returns the file record", async () => {
    const result = await client.callTool({
      name: "get_file",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as { id: number };
    expect(parsed.id).toBe(42);
  });

  it("get_file returns a deleted file, saying when and by whom", async () => {
    const result = await client.callTool({
      name: "get_file",
      arguments: { fileId: 43 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    expect(parseText(result.content)).toMatchObject({
      id: 43,
      deletedAt: "2025-01-02T00:00:00.000Z",
      deletedBy: null,
      deletedByToken: { id: "token-1", name: "Lab script" },
    });
  });

  it("get_file_download_url returns a presigned URL", async () => {
    const result = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      fileId: number;
      filename: string;
      downloadUrl: string;
      expiresInSeconds: number;
      instrumentId: string;
      runId: string;
      unclaimed: boolean;
    };
    expect(parsed.fileId).toBe(42);
    expect(parsed.downloadUrl).toContain("s3.example.com");
    expect(parsed.expiresInSeconds).toBeGreaterThan(0);
    expect(parsed.instrumentId).toBe("test-plate-reader");
    expect(parsed.runId).toBe("run-1");
    expect(parsed.unclaimed).toBe(true);
  });

  it("get_file_download_url says when someone has claimed the file's run", async () => {
    const { getRunClaimStatus } = await import("@/lib/api/run-attributions");
    vi.mocked(getRunClaimStatus).mockResolvedValueOnce({
      instrumentId: "test-plate-reader",
      runId: "run-1",
      unclaimed: false,
    });
    const result = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    expect(
      (parseText(result.content) as { unclaimed: boolean }).unclaimed
    ).toBe(false);
  });

  it("get_file_download_url reports not found when the run is gone", async () => {
    const { getRunClaimStatus } = await import("@/lib/api/run-attributions");
    vi.mocked(getRunClaimStatus).mockResolvedValueOnce(null);
    const result = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBe(true);
  });

  it("get_run_archive returns a presigned URL on cache hit", async () => {
    const result = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      status: string;
      downloadUrl?: string;
      filename?: string;
      sizeBytes?: number;
      expiresInSeconds?: number;
      contentType?: string;
    };
    expect(parsed.status).toBe("ready");
    expect(parsed.downloadUrl).toContain("s3.example.com");
    expect(parsed.filename).toBe("run-1.zip");
    expect(parsed.expiresInSeconds).toBe(900);
    expect(parsed.contentType).toBe("application/zip");
    expect((parsed as { unclaimed?: boolean }).unclaimed).toBe(true);
  });

  it("get_run_archive returns a job and retry hint while building", async () => {
    const { prepareRunArchive } = await import("@/lib/api/run-archive");
    vi.mocked(prepareRunArchive).mockResolvedValueOnce({
      ok: true,
      status: "building",
      jobId: "job-abc",
      runId: "run-1",
      unclaimed: false,
      ownsBuild: true,
      retryAfterSeconds: 5,
    });

    const result = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      status: string;
      jobId?: string;
      retryAfterSeconds?: number;
      hint?: string;
    };
    expect(parsed.status).toBe("building");
    expect(parsed.jobId).toBe("job-abc");
    expect(parsed.retryAfterSeconds).toBe(5);
    expect(parsed.hint).toMatch(/get_run_archive/);
    expect((parsed as { unclaimed?: boolean }).unclaimed).toBe(false);
  });

  // The tool names the run by the stored ID that `prepareRunArchive` found,
  // not by the ID in the call, which can have spaces around it.
  it("get_run_archive reports the stored run ID, not the one in the call", async () => {
    const ready = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: " run-1 " },
    });
    expect(ready.isError).toBeFalsy();
    expect((parseText(ready.content) as { runId: string }).runId).toBe("run-1");

    const { prepareRunArchive } = await import("@/lib/api/run-archive");
    vi.mocked(prepareRunArchive).mockResolvedValueOnce({
      ok: true,
      status: "building",
      jobId: "job-abc",
      runId: "run-1",
      unclaimed: false,
      ownsBuild: true,
      retryAfterSeconds: 5,
    });
    const building = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: " run-1 " },
    });
    expect(building.isError).toBeFalsy();
    expect((parseText(building.content) as { runId: string }).runId).toBe(
      "run-1"
    );
  });

  it("get_run_archive surfaces a clear error when no files are downloadable", async () => {
    const { prepareRunArchive } = await import("@/lib/api/run-archive");
    vi.mocked(prepareRunArchive).mockResolvedValueOnce({
      ok: false,
      status: 404,
      message: "No downloadable files for this run",
    });

    const result = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: "run-empty" },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "No downloadable files for this run" },
    ]);
    expect(result.structuredContent).toBeUndefined();
  });

  it("reprocess_file succeeds for a reprocessable file", async () => {
    const result = await client.callTool({
      name: "reprocess_file",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      status: string;
      fileId: number;
    };
    expect(parsed.status).toBe("processing");
    expect(parsed.fileId).toBe(42);
  });

  it("reprocess_file reports a file that is waiting for a processing slot as queued", async () => {
    const result = await client.callTool({
      name: "reprocess_file",
      arguments: { fileId: 43 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      status: string;
      fileId: number;
    };
    expect(parsed.status).toBe("queued");
    expect(parsed.fileId).toBe(43);
  });

  it("dismiss_file returns the soft-deleted file", async () => {
    const { deleteFiles } = await import("@/lib/api/file-deletion");
    vi.mocked(deleteFiles).mockClear();
    const result = await client.callTool({
      name: "dismiss_file",
      arguments: { fileId: 1 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      id: number;
      filename: string;
      alreadyApplied: boolean;
    };
    expect(parsed.id).toBe(1);
    expect(parsed.filename).toBe("a.txt");
    expect(parsed.alreadyApplied).toBe(false);
    // One file, none of its linked files. The in-memory transport has no
    // signed-in user, so no actor is recorded.
    expect(deleteFiles).toHaveBeenCalledWith([1], null, {
      includeLinked: false,
    });
  });

  it("dismiss_file passes on why a file can't be deleted", async () => {
    const result = await client.callTool({
      name: "dismiss_file",
      arguments: { fileId: 2 },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("Wait for processing to finish");
  });

  it("dismiss_file says uploaded files can be deleted too", async () => {
    const { tools } = await client.listTools();
    const description = tools.find(
      (t) => t.name === "dismiss_file"
    )?.description;
    expect(description).toContain("whether or not it has been uploaded");
    expect(description).not.toContain("cannot be dismissed");
  });

  it("dismiss_file says it is deprecated and names delete_files", async () => {
    const { tools } = await client.listTools();
    const dismiss = tools.find((t) => t.name === "dismiss_file");
    expect(dismiss?.description).toMatch(/^Deprecated: use delete_files/);
    expect(dismiss?.title).toContain("Deprecated");
    // Nothing else says so.
    for (const tool of tools.filter((t) => t.name !== "dismiss_file")) {
      expect(tool.description, tool.name).not.toMatch(/^Deprecated/);
    }
  });

  // ---- delete_files and restore_files ------------------------------------

  interface FileResult {
    alreadyApplied?: boolean;
    deletedBy?: string | null;
    deletedByToken?: { id: string; name: string } | null;
    error?: {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };
    filename: string | null;
    id: number;
    ok: boolean;
    status?: number;
  }

  it("delete_files answers a result for each file, in the order given", async () => {
    const { deleteRunFiles } = await import("@/lib/api/file-batch");
    vi.mocked(deleteRunFiles).mockClear();
    const result = await client.callTool({
      name: "delete_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        fileIds: [1, 2, 3, 99],
        includeLinked: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      instrumentId: string;
      runId: string;
      results: FileResult[];
      linked: { id: number; relation: string }[];
      counts: Record<string, number>;
    };
    expect(parsed.instrumentId).toBe("test-plate-reader");
    expect(parsed.runId).toBe("run-1");
    expect(parsed.results.map((file) => file.id)).toEqual([1, 2, 3, 99]);
    expect(parsed.results[0]).toMatchObject({
      ok: true,
      filename: "a.txt",
      deletedBy: "user-1",
      deletedByToken: null,
      alreadyApplied: false,
    });
    // A refused file keeps its place and says why.
    expect(parsed.results[1]).toMatchObject({
      ok: false,
      filename: "b.txt",
      status: 409,
      error: {
        code: "CONFLICT",
        message: expect.stringContaining("Wait for processing to finish"),
        details: { reason: "file_processing", status: "processing" },
      },
    });
    expect(parsed.results[2]).toMatchObject({
      ok: true,
      deletedBy: null,
      deletedByToken: { id: "token-1", name: "Lab script" },
      alreadyApplied: true,
    });
    expect(parsed.results[3]).toMatchObject({
      ok: false,
      filename: null,
      status: 404,
    });
    expect(parsed.counts).toEqual({
      deleted: 1,
      alreadyDeleted: 1,
      failed: 2,
    });
    expect(parsed.linked).toEqual([
      expect.objectContaining({ id: 10, relation: "video" }),
    ]);
    // The in-memory transport has no signed-in user, so no actor is recorded.
    expect(deleteRunFiles).toHaveBeenCalledWith({
      instrumentId: "test-plate-reader",
      runId: "run-1",
      fileIds: [1, 2, 3, 99],
      includeLinked: true,
      actor: null,
    });
  });

  it("delete_files leaves the linked files alone unless includeLinked is true, like the REST route", async () => {
    const { deleteRunFiles } = await import("@/lib/api/file-batch");
    vi.mocked(deleteRunFiles).mockClear();
    const result = await client.callTool({
      name: "delete_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        fileIds: [1],
      },
    });

    expect(result.isError).toBeFalsy();
    expect((parseText(result.content) as { linked: unknown[] }).linked).toEqual(
      []
    );
    expect(deleteRunFiles).toHaveBeenCalledWith(
      expect.objectContaining({ includeLinked: false })
    );
  });

  it("delete_files fails for a run that doesn't exist", async () => {
    const result = await client.callTool({
      name: "delete_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "no-such-run",
        fileIds: [1],
      },
    });

    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("Run 'no-such-run' not found");
  });

  it("delete_files and restore_files take 1 to 100 file IDs", async () => {
    const { tools } = await client.listTools();
    for (const name of ["delete_files", "restore_files"]) {
      const fileIds = tools.find((t) => t.name === name)?.inputSchema.properties
        ?.fileIds as { minItems?: number; maxItems?: number };
      expect(fileIds, name).toMatchObject({ minItems: 1, maxItems: 100 });

      for (const ids of [[], Array.from({ length: 101 }, (_, i) => i + 1)]) {
        const result = await client.callTool({
          name,
          arguments: {
            instrumentId: "test-plate-reader",
            runId: "run-1",
            fileIds: ids,
          },
        });
        expect(result.isError, `${name} with ${ids.length} IDs`).toBe(true);
      }
    }
  });

  it("delete_files and restore_files take no user ID, because the signed-in user acts", async () => {
    const { tools } = await client.listTools();
    for (const name of ["delete_files", "restore_files"]) {
      expect(
        tools.find((t) => t.name === name)?.inputSchema.properties,
        name
      ).not.toHaveProperty("userId");
    }
  });

  it("restore_files answers a result for each file, with a refused file's holder named", async () => {
    const { restoreRunFiles } = await import("@/lib/api/file-batch");
    vi.mocked(restoreRunFiles).mockClear();
    const result = await client.callTool({
      name: "restore_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        fileIds: [1, 2],
        includeLinked: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      results: FileResult[];
      linked: (FileResult & { relation: string })[];
      counts: Record<string, number>;
    };
    expect(parsed.results[0]).toMatchObject({
      ok: true,
      id: 1,
      alreadyApplied: false,
    });
    expect(parsed.results[1]).toMatchObject({
      ok: false,
      id: 2,
      status: 409,
      error: {
        code: "CONFLICT",
        details: {
          reason: "path_in_use",
          held_by: { id: 7, filename: "b.txt" },
        },
      },
    });
    // Each linked file has its own result, and one can be refused.
    expect(parsed.linked.map((file) => [file.relation, file.ok])).toEqual([
      ["video", true],
      ["preview_image", false],
    ]);
    expect(parsed.counts).toEqual({
      restored: 1,
      alreadyRestored: 0,
      failed: 1,
    });
    expect(restoreRunFiles).toHaveBeenCalledWith({
      instrumentId: "test-plate-reader",
      runId: "run-1",
      fileIds: [1, 2],
      includeLinked: true,
      actor: null,
    });
  });

  it("restore_files leaves the linked files alone unless includeLinked is true, like the REST route", async () => {
    const { restoreRunFiles } = await import("@/lib/api/file-batch");
    vi.mocked(restoreRunFiles).mockClear();
    const result = await client.callTool({
      name: "restore_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        fileIds: [1],
      },
    });

    expect(result.isError).toBeFalsy();
    expect((parseText(result.content) as { linked: unknown[] }).linked).toEqual(
      []
    );
    expect(restoreRunFiles).toHaveBeenCalledWith(
      expect.objectContaining({ includeLinked: false })
    );
  });

  it("delete_files and restore_files tell the assistant to confirm before it includes linked files", async () => {
    const { tools } = await client.listTools();
    for (const name of ["delete_files", "restore_files"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.description, name).toContain(
        "Before you pass includeLinked: true, tell the user"
      );
      const includeLinked = tool?.inputSchema.properties?.includeLinked as {
        description?: string;
      };
      expect(includeLinked.description, name).toContain("Default false");
    }
  });

  it("restore_files fails for a run that doesn't exist", async () => {
    const result = await client.callTool({
      name: "restore_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "no-such-run",
        fileIds: [1],
      },
    });

    expect(result.isError).toBe(true);
  });

  it("list_run_files leaves deleted files out unless includeDeleted is true", async () => {
    const { getRunFilesPage } = await import("@/lib/api/instrument-runs");
    vi.mocked(getRunFilesPage).mockClear();
    await client.callTool({
      name: "list_run_files",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    await client.callTool({
      name: "list_run_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        includeDeleted: true,
      },
    });

    expect(vi.mocked(getRunFilesPage).mock.calls.map(([, o]) => o)).toEqual([
      expect.objectContaining({ includeDeleted: false }),
      expect.objectContaining({ includeDeleted: true }),
    ]);
  });

  it("list_run_files says when each deleted file was deleted and by whom", async () => {
    const { getRunFilesPage } = await import("@/lib/api/instrument-runs");
    const file = (id: number, deleted: Record<string, unknown>) =>
      ({
        id,
        filename: `f${id}.csv`,
        relativePath: `f${id}.csv`,
        category: "raw",
        status: "uploaded",
        sizeBytes: 1,
        contentType: "text/csv",
        errorMessage: null,
        uploadFailureReason: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        uploadedAt: new Date("2026-01-01T00:00:00Z"),
        processedAt: null,
        deletedAt: null,
        deletedBy: null,
        deletedByToken: null,
        ...deleted,
      }) as never;
    const deletedAt = new Date("2026-01-02T00:00:00Z");
    vi.mocked(getRunFilesPage).mockResolvedValueOnce({
      data: [
        file(1, {}),
        file(2, { deletedAt, deletedBy: "user-1" }),
        file(3, { deletedAt, deletedByToken: "token-1" }),
      ],
      pagination: { page: 1, per_page: 50, total: 3, total_pages: 1 },
    });

    const result = await client.callTool({
      name: "list_run_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        includeDeleted: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const { data } = parseText(result.content) as {
      data: Record<string, unknown>[];
    };
    expect(
      data.map((f) => [f.deletedAt, f.deletedBy, f.deletedByToken])
    ).toEqual([
      [null, null, null],
      ["2026-01-02T00:00:00.000Z", "user-1", null],
      ["2026-01-02T00:00:00.000Z", null, { id: "token-1", name: "Lab script" }],
    ]);
  });

  it("get_watcher_heartbeats returns heartbeat history", async () => {
    const result = await client.callTool({
      name: "get_watcher_heartbeats",
      arguments: { watcherId: "watcher-1", hours: 12 },
    });
    expect(result.isError).toBeFalsy();
    expectStructuredMatchesText(result);
    const parsed = parseText(result.content) as {
      watcherId: string;
      sinceIso: string;
      lookbackHours: number;
      total: number;
      heartbeats: unknown[];
    };
    expect(parsed.watcherId).toBe("watcher-1");
    expect(parsed.lookbackHours).toBe(12);
    expect(parsed.total).toBe(1);
    expect(parsed.heartbeats).toHaveLength(1);
    expect(parsed.sinceIso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  // ---- Tool execution (error paths) ---------------------------------------

  it("get_instrument returns error for nonexistent instrument", async () => {
    const result = await client.callTool({
      name: "get_instrument",
      arguments: { instrumentId: "nonexistent" },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("not found");
  });

  it("get_run returns error for nonexistent run", async () => {
    const result = await client.callTool({
      name: "get_run",
      arguments: { instrumentId: "test-plate-reader", runId: "nonexistent" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]
      ?.text;
    expect(text).toContain("not found");
  });

  it("get_run include=failure_summary attaches summary", async () => {
    const { getRunFailureSummary } = await import("@/lib/api/run-reports");
    const result = await client.callTool({
      name: "get_run",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        include: ["failure_summary"],
      },
    });
    expect(result.isError).toBeFalsy();
    expect(getRunFailureSummary).toHaveBeenCalled();
    const parsed = parseText(result.content) as {
      failureSummary: { totalFiles: number };
    };
    expect(parsed.failureSummary).toHaveProperty("totalFiles");
    expectStructuredMatchesText(result);
  });

  it("get_run_report returns bounded processed CSV sample", async () => {
    const result = await client.callTool({
      name: "get_run_report",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      processedCsv: { sampleRowLimit: number };
    };
    expect(parsed.processedCsv.sampleRowLimit).toBe(20);
    expect(parsed).not.toHaveProperty("ok");
    expectStructuredMatchesText(result);
  });

  it("get_run_report advertises the run-report UI resource", async () => {
    const { tools } = await client.listTools();
    const report = tools.find((t) => t.name === "get_run_report");
    expect(report?._meta).toEqual({
      ui: {
        resourceUri: "ui://data-hub/run-report",
        visibility: ["model", "app"],
      },
      "ui/resourceUri": "ui://data-hub/run-report",
    });
  });

  it("report_view tools are app-visible and require an authenticated user", async () => {
    const { tools } = await client.listTools();
    for (const name of ["report_view_items", "report_view_file_url"] as const) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta).toEqual({
        ui: {
          resourceUri: "ui://data-hub/run-report",
          visibility: ["app"],
        },
        "ui/resourceUri": "ui://data-hub/run-report",
      });
      const result = await client.callTool({
        name,
        arguments:
          name === "report_view_file_url"
            ? {
                instrumentId: "test-plate-reader",
                runId: "run-1",
                fileId: 42,
              }
            : {
                instrumentId: "test-plate-reader",
                runId: "run-1",
                kind: "image",
              },
      });
      expect(result.isError).toBe(true);
      const { text } = (
        result.content as Array<{ type: string; text: string }>
      )[0];
      expect(text).toBe("Authenticated user not available on this session.");
    }
  });

  it("list_run_files returns error for nonexistent run", async () => {
    const result = await client.callTool({
      name: "list_run_files",
      arguments: { instrumentId: "test-plate-reader", runId: "nonexistent" },
    });
    expect(result.isError).toBe(true);
  });

  it("list_run_files returns a paginated payload and forwards page args", async () => {
    const { getRunFilesPage } = await import("@/lib/api/instrument-runs");
    vi.mocked(getRunFilesPage).mockResolvedValueOnce({
      data: [
        {
          id: 1,
          filename: "data.csv",
          relativePath: "data.csv",
          category: "raw",
          status: "uploaded",
          sizeBytes: 42,
          contentType: "text/csv",
          errorMessage: null,
          uploadFailureReason: null,
          createdAt: new Date("2026-01-01T00:00:00Z"),
          uploadedAt: new Date("2026-01-01T00:00:00Z"),
          processedAt: null,
          deletedAt: null,
          deletedBy: null,
          deletedByToken: null,
          // Fields below should be stripped from the MCP payload.
          s3Bucket: "secret-bucket",
          s3Key: "secret/key",
          metadata: { huge: "blob" },
        } as never,
      ],
      pagination: { page: 2, per_page: 10, total: 25, total_pages: 3 },
    });

    const result = await client.callTool({
      name: "list_run_files",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        page: 2,
        perPage: 10,
        status: ["detected", "upload_requested"],
      },
    });

    expect(result.isError).toBeFalsy();
    expect(getRunFilesPage).toHaveBeenCalledWith(MOCK_RUN_UUID_1, {
      page: 2,
      perPage: 10,
      includeDeleted: false,
      statuses: ["detected", "upload_requested"],
    });
    const payload = parseText(result.content) as {
      data: Record<string, unknown>[];
      pagination: Record<string, unknown>;
    };
    expect(payload.pagination).toEqual({
      page: 2,
      per_page: 10,
      total: 25,
      total_pages: 3,
    });
    expect(payload.data[0]).not.toHaveProperty("s3Bucket");
    expect(payload.data[0]).not.toHaveProperty("s3Key");
    expect(payload.data[0]).not.toHaveProperty("metadata");
    expect(payload.data[0].filename).toBe("data.csv");
    expectStructuredMatchesText(result);
  });

  it("get_file returns error for nonexistent file", async () => {
    const result = await client.callTool({
      name: "get_file",
      arguments: { fileId: 999 },
    });
    expect(result.isError).toBe(true);
  });

  it("get_file_download_url returns error for unuploaded file", async () => {
    const result = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 99 },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("not been uploaded");
  });

  it("reprocess_file returns error when the core helper reports failure", async () => {
    const result = await client.callTool({
      name: "reprocess_file",
      arguments: { fileId: 123 },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("not found");
    // The error payload prefixes the structured code so clients can branch
    // on NOT_FOUND vs CONFLICT vs INTERNAL_ERROR without parsing the message.
    expect(text).toContain("[NOT_FOUND]");
  });

  it("reprocess tool descriptions and status filters name the queued status", async () => {
    const { tools } = await client.listTools();
    const byName = (name: string) => tools.find((t) => t.name === name);

    expect(byName("reprocess_file")?.description).toContain("'queued'");
    expect(byName("reprocess_run")?.description).toContain("'queued'");

    const fileStatuses = (
      byName("list_run_files")?.inputSchema.properties?.status as
        | { items: { enum: string[] } }
        | undefined
    )?.items.enum;
    expect(fileStatuses).toContain("queued");

    const runStatuses = (
      byName("search_runs")?.inputSchema.properties?.status as
        | { items: { enum: string[] } }
        | undefined
    )?.items.enum;
    expect(runStatuses).toContain("queued");
  });

  it("reprocess_file is annotated as destructive", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "reprocess_file");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });

  it("list_run_attributors returns the mocked list", async () => {
    const result = await client.callTool({
      name: "list_run_attributors",
      arguments: { instrumentId: "test-plate-reader" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      attributors: Array<{ userId: string; displayName: string }>;
    };
    expect(parsed).toEqual({
      attributors: [{ userId: "u-1", displayName: "Alice" }],
    });
    expectStructuredMatchesText(result);
  });

  it("list_lab_notebooks returns lab notebooks in the REST shape with pagination", async () => {
    const { listNotebooks } = await import("@/lib/api/notebooks");
    vi.mocked(listNotebooks).mockClear();
    const result = await client.callTool({
      name: "list_lab_notebooks",
      arguments: { query: "growth", sort: "name" },
    });
    expect(result.isError).toBeFalsy();
    expect(listNotebooks).toHaveBeenCalledWith(
      expect.objectContaining({ query: "growth", sort: "name", perPage: 20 })
    );
    const parsed = parseText(result.content) as {
      data: Record<string, unknown>[];
      pagination: unknown;
    };
    expect(parsed.data[0]).toMatchObject({
      id: "33333333-3333-4333-a333-333333333333",
      name: "Growth curve method",
      run_count: 2,
      owner: { id: "u-1", displayName: "Alice" },
      updated_by: null,
      updated_by_token: { id: "t-1", name: "Lab script" },
    });
    expect(parsed.pagination).toEqual({
      page: 1,
      per_page: 20,
      total: 1,
      total_pages: 1,
    });
    expectStructuredMatchesText(result);
  });

  it('list_lab_notebooks rejects ownerId="me" without auth', async () => {
    const result = await client.callTool({
      name: "list_lab_notebooks",
      arguments: { ownerId: "me" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]
      ?.text;
    expect(text).toContain('ownerId="me"');
  });

  it("get_lab_notebook returns one lab notebook, or an error when there is none", async () => {
    const found = await client.callTool({
      name: "get_lab_notebook",
      arguments: { labNotebookId: "33333333-3333-4333-a333-333333333333" },
    });
    expect(found.isError).toBeFalsy();
    expect(parseText(found.content)).toMatchObject({
      name: "Growth curve method",
      deleted_at: null,
    });
    expectStructuredMatchesText(found);

    const missing = await client.callTool({
      name: "get_lab_notebook",
      arguments: { labNotebookId: "not-a-notebook" },
    });
    expect(missing.isError).toBe(true);
    const text = (missing.content as Array<{ type: string; text: string }>)[0]
      ?.text;
    expect(text).toContain("not found");
  });

  it("get_run lists the run's lab notebooks", async () => {
    const { listNotebooksForRun } = await import("@/lib/api/notebooks");
    vi.mocked(listNotebooksForRun).mockResolvedValueOnce([
      {
        id: "33333333-3333-4333-a333-333333333333",
        runId: MOCK_RUN_UUID_1,
        name: "Growth curve method",
        url: "https://example.com/eln/growth",
        urlKey: "example.com/eln/growth",
        linkedAt: new Date("2025-01-02T00:00:00.000Z"),
        linkedBy: {
          kind: "user",
          user: {
            userId: "u-1",
            displayName: "Alice",
            initials: "A",
            avatarUrl: null,
          },
        },
      },
    ]);
    const result = await client.callTool({
      name: "get_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty("notebookLinks");
    expect(parsed.labNotebooks).toEqual([
      {
        id: "33333333-3333-4333-a333-333333333333",
        name: "Growth curve method",
        url: "https://example.com/eln/growth",
        url_key: "example.com/eln/growth",
        linked_at: "2025-01-02T00:00:00.000Z",
        linked_by: {
          id: "u-1",
          displayName: "Alice",
          initials: "A",
          avatarUrl: null,
        },
        linked_by_token: null,
      },
    ]);
    expectStructuredMatchesText(result);
  });

  it("list_run_comments returns structured comments payload", async () => {
    const result = await client.callTool({
      name: "list_run_comments",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as { comments: unknown[] };
    expect(parsed).toEqual({ comments: [] });
    expectStructuredMatchesText(result);
  });

  it("reprocess_run returns structured queue counts", async () => {
    const result = await client.callTool({
      name: "reprocess_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseText(result.content) as {
      instrumentId: string;
      filesQueued: number;
      filesFailed: number;
    };
    expect(parsed.instrumentId).toBe("test-plate-reader");
    expect(parsed.filesQueued).toBe(1);
    expect(parsed.filesFailed).toBe(0);
    expectStructuredMatchesText(result);
  });

  it("cancel_queued_files returns the number of files cancelled", async () => {
    const result = await client.callTool({
      name: "cancel_queued_files",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBeFalsy();
    expect(parseText(result.content)).toEqual({
      instrumentId: "test-plate-reader",
      runId: "run-1",
      filesCancelled: 3,
    });
    expectStructuredMatchesText(result);
  });

  it("cancel_queued_files reports an unknown run as an error", async () => {
    const result = await client.callTool({
      name: "cancel_queued_files",
      arguments: { instrumentId: "test-plate-reader", runId: "no-such-run" },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("not found");
  });

  it("cancel_queued_files is a write tool that does not delete anything", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "cancel_queued_files");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(tool?.description).toContain("'failed'");
  });

  it("delete_run and restore_run return structured lifecycle payloads", async () => {
    const deleted = await client.callTool({
      name: "delete_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(deleted.isError).toBeFalsy();
    const deletedPayload = parseText(deleted.content) as {
      alreadyApplied: boolean;
      deletedAt: string;
    };
    expect(deletedPayload.alreadyApplied).toBe(false);
    expect(deletedPayload.deletedAt).toBeTruthy();
    expectStructuredMatchesText(deleted);

    const restored = await client.callTool({
      name: "restore_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(restored.isError).toBeFalsy();
    const restoredPayload = parseText(restored.content) as {
      deletedAt: null;
      alreadyApplied: boolean;
    };
    expect(restoredPayload.deletedAt).toBeNull();
    expect(restoredPayload.alreadyApplied).toBe(false);
    expectStructuredMatchesText(restored);
  });

  it("request_run_upload tools return structured queue payloads", async () => {
    const one = await client.callTool({
      name: "request_run_upload",
      arguments: {
        instrumentId: "test-plate-reader",
        runId: "run-1",
        fileIds: [1],
      },
    });
    expect(one.isError).toBeFalsy();
    const onePayload = parseText(one.content) as {
      filesQueued: number;
      files: Array<{ id: number; filename: string }>;
    };
    expect(onePayload.filesQueued).toBe(1);
    expect(onePayload.files).toEqual([
      expect.objectContaining({ id: 1, filename: "a.txt" }),
    ]);
    expectStructuredMatchesText(one);

    const all = await client.callTool({
      name: "request_run_upload_all",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(all.isError).toBeFalsy();
    const allPayload = parseText(all.content) as { filesQueued: number };
    expect(allPayload.filesQueued).toBe(2);
    expectStructuredMatchesText(all);
  });

  it("comment mutation tools require authInfo on the in-memory transport", async () => {
    for (const call of [
      {
        name: "add_run_comment",
        arguments: {
          instrumentId: "test-plate-reader",
          runId: "run-1",
          body: "hi",
        },
      },
      {
        name: "edit_run_comment",
        arguments: { commentId: "c-1", body: "edited" },
      },
      {
        name: "delete_run_comment",
        arguments: { commentId: "c-1" },
      },
    ] as const) {
      const result = await client.callTool(call);
      expect(result.isError).toBe(true);
      const { text } = (
        result.content as Array<{ type: string; text: string }>
      )[0];
      expect(text).toContain("Authenticated user not available");
      expect(result.structuredContent).toBeUndefined();
    }
  });

  // The in-memory transport does not supply `authInfo`, so the tool must
  // refuse to attribute anything. The happy path lives in the HTTP suite
  // where a real Bearer token resolves `authInfo.extra.userId`.
  it("claim_run without authInfo reports an authenticated-user error", async () => {
    const result = await client.callTool({
      name: "claim_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("Authenticated user not available");
  });

  it("claim_runs without authInfo reports an authenticated-user error", async () => {
    const result = await client.callTool({
      name: "claim_runs",
      arguments: {
        instrumentId: "test-plate-reader",
        runIds: ["run-1", "missing"],
      },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("Authenticated user not available");
  });

  it("unclaim_run without authInfo reports an authenticated-user error", async () => {
    const result = await client.callTool({
      name: "unclaim_run",
      arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("Authenticated user not available");
  });

  it("get_instrument_filter_options returns plate-reader options", async () => {
    const result = await client.callTool({
      name: "get_instrument_filter_options",
      arguments: { instrumentId: "test-plate-reader" },
    });
    expect(result.isError).toBeFalsy();
    const payload = parseText(result.content) as {
      instrumentId: string;
      options: { wavelengths: string[] };
    };
    expect(payload.instrumentId).toBe("test-plate-reader");
    expect(payload.options.wavelengths).toContain("450");
    expect(result.structuredContent).toEqual(payload);
  });

  it("get_instrument_filter_options errors for unknown instruments", async () => {
    const result = await client.callTool({
      name: "get_instrument_filter_options",
      arguments: { instrumentId: "does-not-exist" },
    });
    expect(result.isError).toBe(true);
    const { text } = (
      result.content as Array<{ type: string; text: string }>
    )[0];
    expect(text).toContain("not found");
  });

  // ---- Resources -----------------------------------------------------------

  it("lists resources including instruments, me, and glossary", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("datahub://instruments");
    expect(uris).toContain("datahub://me");
    expect(uris).toContain("datahub://glossary");
    expect(uris).toContain("ui://data-hub/run-report");
  });

  it("run-report UI resource advertises the MCP Apps MIME type and CSP", async () => {
    const { resources } = await client.listResources();
    const runReport = resources.find(
      (r) => r.uri === "ui://data-hub/run-report"
    );
    expect(runReport?.mimeType).toBe("text/html;profile=mcp-app");
    const listMeta = runReport?._meta as
      | {
          ui?: {
            csp?: { resourceDomains?: string[] };
            prefersBorder?: boolean;
          };
        }
      | undefined;
    expect(listMeta?.ui?.prefersBorder).toBe(true);
    expect(listMeta?.ui?.csp?.resourceDomains).toEqual(
      expect.arrayContaining(["http://localhost:3000"])
    );

    const { contents } = await client.readResource({
      uri: "ui://data-hub/run-report",
    });
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect((contents[0] as { text: string }).text).toMatch(/<!DOCTYPE html/i);
    const readMeta = contents[0]._meta as
      | {
          ui?: {
            csp?: { connectDomains?: string[]; frameDomains?: string[] };
          };
        }
      | undefined;
    expect(readMeta?.ui?.csp?.frameDomains).toEqual(
      expect.arrayContaining(["http://localhost:3000"])
    );
    // The View reads CSV and JSON bodies straight from S3, so `connect-src`
    // carries the same origins rather than being empty.
    expect(readMeta?.ui?.csp?.connectDomains).toEqual(
      readMeta?.ui?.csp?.frameDomains
    );
  });

  it("reads the glossary resource", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://glossary",
    });
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toHaveProperty("runStatus");
    expect(parsed).toHaveProperty("dates");
    expect(parsed).not.toHaveProperty("toolRouting");
    // Queued sits between uploaded and processing, in the values and in the
    // priority order the derivation text spells out.
    const values = parsed.runStatus.values.map(
      (v: { value: string }) => v.value
    );
    expect(values.indexOf("queued")).toBe(values.indexOf("uploaded") + 1);
    expect(values.indexOf("processing")).toBe(values.indexOf("queued") + 1);
    expect(parsed.runStatus.derivation).toMatch(
      /uploaded > queued[^>]*> processing/
    );
  });

  it("exposes server instructions after initialize", () => {
    expect(client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);
  });

  it("reads the instruments resource", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://instruments",
    });
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe("application/json");
    expect("text" in contents[0]).toBe(true);
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "test-plate-reader" }),
      ])
    );
  });

  it("lists resource templates for filter options", async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(
      resourceTemplates.some((t) => t.uriTemplate.includes("filter-options"))
    ).toBe(true);
  });

  it("lists a resource template for docs pages", async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(
      resourceTemplates.some((t) => t.uriTemplate === "datahub://docs/{page}")
    ).toBe(true);
  });

  it("lists each docs page, but not the changelog, with a distinct name", async () => {
    const { resources } = await client.listResources();
    const docs = resources.filter((r) => r.uri.startsWith("datahub://docs/"));
    expect(docs.map((r) => r.uri)).toContain("datahub://docs/manage-tokens");
    expect(docs.some((r) => r.uri.includes("changelog"))).toBe(false);
    expect(docs.every((r) => r.mimeType === "text/markdown")).toBe(true);
    const names = docs.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining(["Overview", "API overview", "MCP overview"])
    );
  });

  it("reads a docs page resource as Markdown", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://docs/manage-tokens",
    });
    expect(contents[0]?.mimeType).toBe("text/markdown");
    expect((contents[0] as { text: string }).text).toContain(
      "## Revoke a token"
    );
  });

  it("explains an unknown docs page resource", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://docs/no-such-page",
    });
    expect((contents[0] as { text: string }).text).toContain("not found");
  });

  it("completes docs page IDs", async () => {
    const result = await client.complete({
      ref: { type: "ref/resource", uri: "datahub://docs/{page}" },
      argument: { name: "page", value: "manage-" },
    });
    expect(result.completion.values).toEqual(
      expect.arrayContaining(["manage-tokens", "manage-members"])
    );
  });

  it("filter-options list surfaces both plate-reader and gel-doc instruments", async () => {
    const { resources } = await client.listResources();
    const filterOptionUris = resources
      .map((r) => r.uri)
      .filter((uri) => uri.includes("/filter-options"));
    expect(
      filterOptionUris.some((uri) => uri.includes("test-plate-reader"))
    ).toBe(true);
    expect(filterOptionUris.some((uri) => uri.includes("test-gel-doc"))).toBe(
      true
    );
  });

  it("reads plate-reader filter options", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://instruments/test-plate-reader/filter-options",
    });
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toHaveProperty("wavelengths");
    expect(parsed).toHaveProperty("measurementModes");
  });

  it("reads gel-doc filter options", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://instruments/test-gel-doc/filter-options",
    });
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toHaveProperty("captureTypes");
    expect(parsed).toHaveProperty("colors");
  });

  it("filter-options read surfaces a structured error for unfilterable instrument types", async () => {
    // MOCK_GENERIC_INSTRUMENT exists in getInstrumentById but has an
    // instrumentType ('generic') that's not in FILTERABLE_INSTRUMENT_TYPES.
    // The resource template should respond with an explanatory error object.
    const { contents } = await client.readResource({
      uri: "datahub://instruments/test-generic/filter-options",
    });
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toHaveProperty("error");
    expect(String(parsed.error)).toContain("generic");
  });

  it("filter-options read surfaces a not-found error for unknown instrument IDs", async () => {
    const { contents } = await client.readResource({
      uri: "datahub://instruments/does-not-exist/filter-options",
    });
    const parsed = JSON.parse(
      (contents[0] as { uri: string; text: string }).text
    );
    expect(parsed).toHaveProperty("error");
    expect(String(parsed.error)).toContain("not found");
  });

  // ---- Prompts -------------------------------------------------------------

  const EXPECTED_PROMPTS = MCP_PROMPT_DEFS.map((p) => p.name);

  it("lists all expected prompts", async () => {
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining([...EXPECTED_PROMPTS]));
    expect(names).toHaveLength(EXPECTED_PROMPTS.length);
  });

  it("every prompt has a non-empty description", async () => {
    const { prompts } = await client.listPrompts();
    for (const prompt of prompts) {
      expect(
        prompt.description,
        `${prompt.name} missing description`
      ).toBeTruthy();
    }
  });

  it("daily_summary prompt returns messages", async () => {
    const result = await client.getPrompt({
      name: "daily_summary",
      arguments: { date: "2025-06-01" },
    });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe("user");
    const { text } = result.messages[0].content as { text: string };
    expect(text).toContain("2025-06-01 (UTC)");
  });

  it("troubleshoot_instrument prompt references heartbeat tool", async () => {
    const result = await client.getPrompt({
      name: "troubleshoot_instrument",
      arguments: { instrumentId: "my-inst" },
    });
    expect(result.messages).toHaveLength(1);
    const { text } = result.messages[0].content as { text: string };
    expect(text).toContain("my-inst");
    expect(text).toContain("get_watcher_heartbeats");
  });

  it("compare_runs prompt includes both run IDs", async () => {
    const result = await client.getPrompt({
      name: "compare_runs",
      arguments: { instrumentId: "my-inst", runId1: "run-1", runId2: "run-2" },
    });
    const { text } = result.messages[0].content as { text: string };
    expect(text).toContain("run-1");
    expect(text).toContain("run-2");
  });

  it("claim_unattributed_runs prompt uses claim_runs", async () => {
    const result = await client.getPrompt({
      name: "claim_unattributed_runs",
      arguments: { instrumentId: "my-inst" },
    });
    const { text } = result.messages[0].content as { text: string };
    expect(text).toContain("claim_runs");
  });

  it("completes instrumentId on troubleshoot_instrument", async () => {
    const result = await client.complete({
      ref: { type: "ref/prompt", name: "troubleshoot_instrument" },
      argument: { name: "instrumentId", value: "test-" },
    });
    expect(result.completion.values).toContain("test-plate-reader");
  });

  it("completes optional instrumentId on find_my_runs", async () => {
    const result = await client.complete({
      ref: { type: "ref/prompt", name: "find_my_runs" },
      argument: { name: "instrumentId", value: "test-" },
    });
    expect(result.completion.values).toContain("test-plate-reader");
  });

  it("completes runId on compare_runs using instrument context", async () => {
    const { buildRunListQuery } = await import("@/lib/api/instrument-runs");
    const result = await client.complete({
      ref: { type: "ref/prompt", name: "compare_runs" },
      argument: { name: "runId1", value: "run-" },
      context: { arguments: { instrumentId: "test-plate-reader" } },
    });
    expect(buildRunListQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        instrumentId: "test-plate-reader",
        search: "run-",
        perPage: 100,
      })
    );
    expect(result.completion.values).toEqual(
      expect.arrayContaining(["run-1", "run-2"])
    );
  });

  it("completes instrumentId on the filter-options resource template", async () => {
    const result = await client.complete({
      ref: {
        type: "ref/resource",
        uri: "datahub://instruments/{instrumentId}/filter-options",
      },
      argument: { name: "instrumentId", value: "test-" },
    });
    expect(result.completion.values).toContain("test-plate-reader");
  });
});

// The anonymous client above records no events, as in production calls
// without a signed-in user. This client signs every request in, as the
// route's auth wrapper does.
describe("MCP download analytics (signed in)", () => {
  const SIGNED_IN: AuthInfo = {
    token: "token",
    clientId: "client-1",
    scopes: ["read", "write"],
    extra: { userId: "user-1" },
  };
  const BUILDING = {
    ok: true as const,
    status: "building" as const,
    jobId: "job-abc",
    runId: "run-1",
    unclaimed: false,
    ownsBuild: true,
    retryAfterSeconds: 5,
  };

  let client: Client;
  let mcpServer: McpServer;

  beforeEach(async () => {
    trackEvent.mockReset();
    mcpServer = new McpServer(
      { name: "data-hub-test", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    registerTools(mcpServer);

    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) =>
      send(message, { ...options, authInfo: SIGNED_IN });
    await Promise.all([
      client.connect(clientTransport),
      mcpServer.connect(serverTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await mcpServer.close();
  });

  function downloadEvents(): unknown[] {
    return trackEvent.mock.calls
      .map(([name]) => name)
      .filter(
        (name) => name === "archive_downloaded" || name === "file_downloaded"
      );
  }

  async function eventProps(name: string): Promise<unknown> {
    const props = trackEvent.mock.calls.find(([n]) => n === name)?.[1];
    return typeof props === "function" ? await props() : props;
  }

  it("records one archive download for a build that becomes ready", async () => {
    const { prepareRunArchive } = await import("@/lib/api/run-archive");
    vi.mocked(prepareRunArchive)
      .mockResolvedValueOnce(BUILDING)
      .mockResolvedValueOnce(BUILDING);

    const statuses: string[] = [];
    for (let call = 0; call < 3; call += 1) {
      const result = await client.callTool({
        name: "get_run_archive",
        arguments: { instrumentId: "test-plate-reader", runId: "run-1" },
      });
      statuses.push((result.structuredContent as { status: string }).status);
    }

    expect(statuses).toEqual(["building", "building", "ready"]);
    expect(downloadEvents()).toEqual(["archive_downloaded"]);
    await expect(eventProps("archive_downloaded")).resolves.toEqual({
      surface: "mcp",
      user_id: "user-1",
      client: "Claude",
    });
  });

  it("records a file download with the file's category", async () => {
    const result = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 42 },
    });
    expect(result.isError).toBeFalsy();
    expect(downloadEvents()).toEqual(["file_downloaded"]);
    await expect(eventProps("file_downloaded")).resolves.toEqual({
      surface: "mcp",
      user_id: "user-1",
      client: "Claude",
      category: "raw",
    });
  });

  it("records the signed-in user as the one who deleted a file", async () => {
    const { deleteFiles } = await import("@/lib/api/file-deletion");
    vi.mocked(deleteFiles).mockClear();
    const result = await client.callTool({
      name: "dismiss_file",
      arguments: { fileId: 1 },
    });
    expect(result.isError).toBeFalsy();
    expect(deleteFiles).toHaveBeenCalledWith(
      [1],
      { kind: "user", userId: "user-1" },
      { includeLinked: false }
    );
  });

  it("passes the signed-in user to delete_files and restore_files as the one who acts", async () => {
    const { deleteRunFiles, restoreRunFiles } = await import(
      "@/lib/api/file-batch"
    );
    vi.mocked(deleteRunFiles).mockClear();
    vi.mocked(restoreRunFiles).mockClear();
    const args = {
      instrumentId: "test-plate-reader",
      runId: "run-1",
      fileIds: [1],
      // A made-up ID in the arguments is never used.
      userId: "someone-else",
    };

    await client.callTool({ name: "delete_files", arguments: args });
    await client.callTool({ name: "restore_files", arguments: args });

    const actor = { kind: "user", userId: "user-1" };
    expect(deleteRunFiles).toHaveBeenCalledWith(
      expect.objectContaining({ actor })
    );
    expect(restoreRunFiles).toHaveBeenCalledWith(
      expect.objectContaining({ actor })
    );
  });

  it("records no download when the tool hands out no link", async () => {
    const { prepareRunArchive } = await import("@/lib/api/run-archive");
    vi.mocked(prepareRunArchive).mockResolvedValueOnce({
      ok: false,
      status: 404,
      message: "No downloadable files for this run",
    });
    const { getRunClaimStatus } = await import("@/lib/api/run-attributions");
    vi.mocked(getRunClaimStatus).mockResolvedValueOnce(null);

    const archive = await client.callTool({
      name: "get_run_archive",
      arguments: { instrumentId: "test-plate-reader", runId: "run-empty" },
    });
    const notUploaded = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 99 },
    });
    // The run was deleted between the two lookups.
    const runGone = await client.callTool({
      name: "get_file_download_url",
      arguments: { fileId: 42 },
    });

    expect([archive, notUploaded, runGone].map((r) => r.isError)).toEqual([
      true,
      true,
      true,
    ]);
    expect(downloadEvents()).toEqual([]);
  });
});

import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { getInstruments, getUserById } from "@/lib/api/dashboard";
import { getInstrumentListWithCounts } from "@/lib/api/instruments";
import type { InstrumentType } from "@/lib/db/schema";
import { completeInstrumentId } from "@/lib/mcp/completions";
import {
  findDoc,
  listDocPages,
  parseDocRef,
  unknownPageMessage,
} from "@/lib/mcp/docs/bundle";
import { DATAHUB_GLOSSARY } from "@/lib/mcp/glossary";
import { resolveInstrumentFilterOptions } from "@/lib/mcp/instrument-filter-options";
import { loadRunReportHtml } from "@/lib/mcp/run-report-html";
import { getMcpUserId } from "@/lib/mcp/tools/helpers";
import {
  MCP_APP_MIME_TYPE,
  RUN_REPORT_UI_RESOURCE_URI,
} from "@/lib/mcp/ui-apps";
import { runReportUiMeta } from "@/lib/mcp/ui-csp";
import {
  docsPageResource,
  glossaryResource,
  instrumentFilterOptionsResource,
  instrumentsResource,
  meResource,
  runReportUiResource,
} from "./resources.defs";

// Instrument types with structured filter-options. Must match `search_runs` args.
const FILTERABLE_INSTRUMENT_TYPES = new Set<InstrumentType>([
  "plate_reader",
  "gel_doc",
  "qpcr",
  "hina_microscope",
  "epson_v700_scanner",
  "aunty",
]);

function filterOptionsDescription(instrumentType: InstrumentType): string {
  switch (instrumentType) {
    case "plate_reader":
      return "Available wavelength, measurement mode, and measurement type values";
    case "gel_doc":
      return "Available capture type, imaging mode, wavelength, and color values";
    case "qpcr":
      return "Available dye channel values";
    case "hina_microscope":
      return "Available channel, dimension, and size values";
    case "epson_v700_scanner":
      return "Available DPI and color mode values";
    case "aunty":
      return "Available experiment type, analysis mode, temperature, and ramp rate values";
    default:
      return "Available filter values";
  }
}

// Clients such as Claude Desktop show only a resource's name in their attach
// menu, so a title that two docs pages share gets the page's slug added.
function docsPageResourceList() {
  const seen = new Set<string>();
  return listDocPages().map(({ page, title, description }) => {
    const name = seen.has(title) ? `${title} (${page})` : title;
    seen.add(title);
    return {
      uri: `datahub://docs/${page}`,
      name,
      description,
      mimeType: docsPageResource.mimeType,
    };
  });
}

export function registerResources(server: McpServer) {
  server.registerResource(
    instrumentsResource.name,
    instrumentsResource.uri,
    {
      description: instrumentsResource.description,
      mimeType: instrumentsResource.mimeType,
    },
    async () => {
      const instruments = await getInstruments();
      return {
        contents: [
          {
            uri: instrumentsResource.uri,
            mimeType: instrumentsResource.mimeType,
            text: JSON.stringify(instruments, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    meResource.name,
    meResource.uri,
    {
      description: meResource.description,
      mimeType: meResource.mimeType,
    },
    async (_uri, ctx) => {
      const userId = getMcpUserId(ctx.http?.authInfo);
      if (!userId) {
        return {
          contents: [
            {
              uri: meResource.uri,
              mimeType: meResource.mimeType,
              text: JSON.stringify(
                { error: "Authenticated user not available on this session." },
                null,
                2
              ),
            },
          ],
        };
      }

      const user = await getUserById(userId);
      if (!user) {
        return {
          contents: [
            {
              uri: meResource.uri,
              mimeType: meResource.mimeType,
              text: JSON.stringify(
                { error: `User '${userId}' not found.` },
                null,
                2
              ),
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: meResource.uri,
            mimeType: meResource.mimeType,
            text: JSON.stringify(user, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    glossaryResource.name,
    glossaryResource.uri,
    {
      description: glossaryResource.description,
      mimeType: glossaryResource.mimeType,
    },
    async () => ({
      contents: [
        {
          uri: glossaryResource.uri,
          mimeType: glossaryResource.mimeType,
          text: JSON.stringify(DATAHUB_GLOSSARY, null, 2),
        },
      ],
    })
  );

  server.registerResource(
    instrumentFilterOptionsResource.name,
    new ResourceTemplate(instrumentFilterOptionsResource.uriTemplate, {
      // `resources/list` calls this outside `withMcpTracking`. A throw would
      // fail the whole list and send the error's message, which for a
      // database error holds the SQL text and bound values, to the client. A
      // failure lists no resources for this template instead.
      list: async () => {
        try {
          const instruments = await getInstrumentListWithCounts();
          const filterable = instruments.filter((i) =>
            FILTERABLE_INSTRUMENT_TYPES.has(i.instrumentType)
          );
          return {
            resources: filterable.map((i) => ({
              uri: `datahub://instruments/${i.id}/filter-options`,
              name: `${i.displayName} filter options`,
              description: `${filterOptionsDescription(i.instrumentType)} for ${i.displayName}`,
              mimeType: "application/json",
            })),
          };
        } catch (error) {
          console.error(
            `[mcp] listing resource ${instrumentFilterOptionsResource.name} failed:`,
            error
          );
          return { resources: [] };
        }
      },
      complete: {
        instrumentId: completeInstrumentId,
      },
    }),
    {
      description: instrumentFilterOptionsResource.description,
      mimeType: instrumentFilterOptionsResource.mimeType,
    },
    async (_uri, variables, _ctx) => {
      const instrumentId = Array.isArray(variables.instrumentId)
        ? variables.instrumentId[0]
        : variables.instrumentId;
      if (!instrumentId) {
        return {
          contents: [
            {
              uri: _uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                { error: "instrumentId is required" },
                null,
                2
              ),
            },
          ],
        };
      }

      const result = await resolveInstrumentFilterOptions(instrumentId);
      const payload = result.ok ? result.options : { error: result.error };

      return {
        contents: [
          {
            uri: _uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    docsPageResource.name,
    new ResourceTemplate(docsPageResource.uriTemplate, {
      list: async () => ({ resources: docsPageResourceList() }),
      complete: {
        page: (value: string) =>
          listDocPages()
            .map(({ page }) => page)
            .filter((page) => page.startsWith(value.toLowerCase())),
      },
    }),
    {
      description: docsPageResource.description,
      mimeType: docsPageResource.mimeType,
    },
    (uri, variables) => {
      const requested = Array.isArray(variables.page)
        ? variables.page[0]
        : variables.page;
      const { page } = parseDocRef(requested ?? "");
      const entry = findDoc(page);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: docsPageResource.mimeType,
            text: entry ? entry.markdown : unknownPageMessage(page),
          },
        ],
      };
    }
  );

  server.registerResource(
    runReportUiResource.name,
    runReportUiResource.uri,
    {
      description: runReportUiResource.description,
      mimeType: runReportUiResource.mimeType,
      _meta: runReportUiMeta(),
    },
    async () => ({
      contents: [
        {
          uri: RUN_REPORT_UI_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: loadRunReportHtml(),
          _meta: runReportUiMeta(),
        },
      ],
    })
  );
}

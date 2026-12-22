import type {
  CodeSearchOptions,
  CodeSearchResult,
  FetchOptions,
  FetchResult,
} from "@minpeter/opensearch";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

import {
  codeSearchDescription,
  webFetchDescription,
  webSearchDescription,
} from "./tool-descriptions.ts";
import type { SearchToolResultItem } from "./tool-io.ts";
import {
  canonicalJsonStringify,
  codeSearchInputSchema,
  createCodeSearchToolResult,
  createFetchToolResult,
  createSearchToolResult,
  createToolErrorResponse,
  getCodeSearchOptions,
  getFetchMaxCharacters,
  getSearchResultCount,
  toCanonicalInputJsonSchema,
  validateToolArguments,
  webFetchInputSchema,
  webSearchInputSchema,
} from "./tool-io.ts";

export interface OpenSearchMcpClientLike {
  readonly codeSearch: (
    query: string,
    options?: CodeSearchOptions
  ) => Promise<CodeSearchResult[]>;
  readonly fetch: (
    urls: readonly string[],
    options?: FetchOptions
  ) => Promise<FetchResult[]>;
  readonly search: (
    query: string,
    maxResults?: number
  ) => Promise<SearchToolResultItem[]>;
}

export interface CreateOpenSearchMcpServerOptions {
  readonly client: OpenSearchMcpClientLike;
  readonly version: string;
}

export interface McpToolDefinition {
  readonly annotations: {
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
    readonly readOnlyHint: boolean;
  };
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly name: "code_search" | "web_fetch" | "web_search";
  readonly title: string;
}

const READ_ONLY_OPEN_WORLD_ANNOTATIONS = Object.freeze({
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  readOnlyHint: true,
});

const MCP_TOOL_CATALOG: readonly McpToolDefinition[] = Object.freeze([
  Object.freeze({
    annotations: READ_ONLY_OPEN_WORLD_ANNOTATIONS,
    description: codeSearchDescription,
    inputSchema: toCanonicalInputJsonSchema(codeSearchInputSchema),
    name: "code_search" as const,
    title: "Code Search",
  }),
  Object.freeze({
    annotations: READ_ONLY_OPEN_WORLD_ANNOTATIONS,
    description: webFetchDescription,
    inputSchema: toCanonicalInputJsonSchema(webFetchInputSchema),
    name: "web_fetch" as const,
    title: "Web Fetch",
  }),
  Object.freeze({
    annotations: READ_ONLY_OPEN_WORLD_ANNOTATIONS,
    description: webSearchDescription,
    inputSchema: toCanonicalInputJsonSchema(webSearchInputSchema),
    name: "web_search" as const,
    title: "Web Search",
  }),
]);

export function getMcpToolCatalog(): readonly McpToolDefinition[] {
  return MCP_TOOL_CATALOG;
}

export function serializeMcpToolCatalog(): string {
  return canonicalJsonStringify({ tools: MCP_TOOL_CATALOG });
}

export function createOpenSearchMcpServer({
  client,
  version,
}: CreateOpenSearchMcpServerOptions): Server {
  const server = new Server(
    {
      name: "opensearch",
      version,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...MCP_TOOL_CATALOG],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { arguments: rawArguments, name } = request.params;

    switch (name) {
      case "code_search": {
        const validated = validateToolArguments(
          "code_search",
          codeSearchInputSchema,
          rawArguments
        );
        if (!validated.ok) {
          return validated.errorResponse;
        }
        try {
          return createCodeSearchToolResult(
            await client.codeSearch(
              validated.data.query,
              getCodeSearchOptions(validated.data)
            )
          );
        } catch (error) {
          return createToolErrorResponse("code_search", "Code search", error);
        }
      }

      case "web_search": {
        const validated = validateToolArguments(
          "web_search",
          webSearchInputSchema,
          rawArguments
        );
        if (!validated.ok) {
          return validated.errorResponse;
        }
        try {
          return createSearchToolResult(
            validated.data.query,
            await client.search(
              validated.data.query,
              getSearchResultCount(validated.data)
            )
          );
        } catch (error) {
          return createToolErrorResponse("web_search", "Search", error);
        }
      }

      case "web_fetch": {
        const validated = validateToolArguments(
          "web_fetch",
          webFetchInputSchema,
          rawArguments
        );
        if (!validated.ok) {
          return validated.errorResponse;
        }
        try {
          const results = await client.fetch(validated.data.urls, {
            maxCharacters: getFetchMaxCharacters(validated.data),
          });
          return createFetchToolResult(results);
        } catch (error) {
          return createToolErrorResponse("web_fetch", "Fetch", error);
        }
      }

      default:
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unknown tool "${name}". Available tools: code_search, web_fetch, web_search.`
        );
    }
  });

  return server;
}

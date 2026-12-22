import {
  NoFetchProviderError,
  SearchEngineError,
  SearchExecutionError,
} from "@minpeter/opensearch";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";

import type { OpenSearchMcpClientLike } from "../server.ts";
import {
  createOpenSearchMcpServer,
  getMcpToolCatalog,
  serializeMcpToolCatalog,
} from "../server.ts";
import type { StructuredToolErrorPayload } from "../tool-io.ts";
import {
  canonicalJsonStringify,
  codeSearchInputSchema,
  createToolErrorResponse,
  webFetchInputSchema,
  webSearchInputSchema,
} from "../tool-io.ts";

const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
const NEGATIVE_BOUNDARY_PATTERN = /Do not use/u;
const CODEX_COMPACTION_THRESHOLD_BYTES = 5000;
const CATALOG_BUDGET_BYTES = 6000;

function createMockClient(
  overrides: Partial<OpenSearchMcpClientLike> = {}
): OpenSearchMcpClientLike {
  return {
    codeSearch: vi.fn().mockResolvedValue([
      {
        language: "TypeScript",
        matches: [{ lineEnd: 12, lineStart: 10, snippet: "const ok = true;" }],
        path: "src/index.ts",
        provider: "grep" as const,
        repo: "minpeter/opensearch",
        url: "https://github.com/minpeter/opensearch/blob/main/src/index.ts",
      },
    ]),
    fetch: vi.fn().mockResolvedValue([
      {
        content: "# Example\n\nBody text",
        length: 20,
        title: "Example",
        url: "https://example.com/article",
      },
    ]),
    search: vi.fn().mockResolvedValue([
      {
        engine: "DuckDuckGo",
        snippet: "Typed JavaScript at scale.",
        title: "TypeScript",
        url: "https://www.typescriptlang.org/",
      },
    ]),
    ...overrides,
  };
}

async function createConnectedHarness(
  overrides: Partial<OpenSearchMcpClientLike> = {}
) {
  const clientMock = createMockClient(overrides);
  const server = createOpenSearchMcpServer({
    client: clientMock,
    version: "0.2.14",
  });
  const mcpClient = new Client({
    name: "opensearch-conformance-test",
    version: "1.0.0",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  return {
    clientMock,
    close: async () => {
      await Promise.all([mcpClient.close(), server.close()]);
    },
    mcpClient,
  };
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function collectObjectSchemaViolations(
  schema: Record<string, unknown>,
  path: string,
  violations: string[]
): void {
  if (schema.additionalProperties !== false) {
    violations.push(`${path} must set additionalProperties: false`);
  }

  const properties = (schema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const required = (schema.required ?? []) as string[];
  if (new Set(required).size !== required.length) {
    violations.push(`${path} required contains duplicates`);
  }

  for (const requiredKey of required) {
    if (!Object.hasOwn(properties, requiredKey)) {
      violations.push(
        `${path} required key "${requiredKey}" must exist in properties`
      );
    }
  }

  for (const [key, propSchema] of Object.entries(properties)) {
    const desc = propSchema.description;
    if (typeof desc !== "string" || desc.trim().length === 0) {
      violations.push(`${path}.${key} must have a non-empty description`);
    }
    if (Object.hasOwn(propSchema, "exclusiveMinimum")) {
      violations.push(
        `${path}.${key} should use minimum instead of exclusiveMinimum`
      );
    }
    collectSchemaViolations(propSchema, `${path}.${key}`, violations);
  }
}

function collectSchemaViolations(
  schema: unknown,
  path = "$",
  violations: string[] = []
): string[] {
  if (typeof schema !== "object" || schema === null) {
    violations.push(`${path} must be a non-null schema object`);
    return violations;
  }
  const record = schema as Record<string, unknown>;
  if (Object.hasOwn(record, "$ref")) {
    violations.push(`${path} must not contain $ref`);
  }
  if (Object.hasOwn(record, "$id")) {
    violations.push(`${path} must not contain $id`);
  }

  if (record.type === "object") {
    collectObjectSchemaViolations(record, path, violations);
  }

  if (record.type === "array") {
    if (
      Array.isArray(record.items) ||
      typeof record.items !== "object" ||
      record.items === null
    ) {
      violations.push(`${path}.items must be a single schema object`);
    } else {
      collectSchemaViolations(record.items, `${path}[]`, violations);
    }
  }

  return violations;
}

function collectUnsortedKeyPaths(
  value: unknown,
  path = "$",
  unsorted: string[] = []
): string[] {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectUnsortedKeyPaths(item, `${path}[${index}]`, unsorted);
    }
    return unsorted;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    const sorted = [...keys].sort(compareStrings);
    if (keys.some((key, index) => key !== sorted[index])) {
      unsorted.push(path);
    }
    for (const key of keys) {
      collectUnsortedKeyPaths(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        unsorted
      );
    }
  }
  return unsorted;
}

function parseErrorPayload(result: {
  readonly content: readonly {
    readonly text?: string;
    readonly type: string;
  }[];
  readonly isError?: boolean;
}): StructuredToolErrorPayload {
  return JSON.parse(
    String(result.content[0]?.text ?? "")
  ) as StructuredToolErrorPayload;
}

describe("MCP tool schema conformance", () => {
  it("exposes closed Draft 2020-12 object schemas with honest required fields and routing-first descriptions", async () => {
    const harness = await createConnectedHarness();
    try {
      const { tools } = await harness.mcpClient.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "code_search",
        "web_fetch",
        "web_search",
      ]);

      for (const tool of tools) {
        expect(tool.name).toMatch(TOOL_NAME_PATTERN);
        expect(typeof tool.title).toBe("string");
        expect(tool.annotations).toEqual({
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
          readOnlyHint: true,
        });
        expect(tool).not.toHaveProperty("outputSchema");
        expect(tool.description).toMatch(NEGATIVE_BOUNDARY_PATTERN);
        expect(tool.description?.length).toBeLessThan(700);

        const inputSchema = tool.inputSchema as Record<string, unknown>;
        expect(inputSchema.$schema).toBe(
          "https://json-schema.org/draft/2020-12/schema"
        );
        expect(inputSchema.type).toBe("object");
        expect(collectSchemaViolations(inputSchema, tool.name)).toEqual([]);

        const schemaBytes = Buffer.byteLength(
          JSON.stringify(inputSchema),
          "utf8"
        );
        expect(schemaBytes).toBeLessThan(CODEX_COMPACTION_THRESHOLD_BYTES);
        expect(schemaBytes).toBeLessThan(2000);
      }

      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect(byName.get("code_search")?.inputSchema.required).toEqual([
        "query",
      ]);
      expect(byName.get("web_search")?.inputSchema.required).toEqual(["query"]);
      expect(byName.get("web_fetch")?.inputSchema.required).toEqual(["urls"]);
    } finally {
      await harness.close();
    }
  });

  it("emits deterministic byte-identical tools/list output under catalog budget (C35)", async () => {
    const harness = await createConnectedHarness();
    try {
      const first = await harness.mcpClient.listTools();
      const second = await harness.mcpClient.listTools();

      const firstSerialized = JSON.stringify(first);
      const secondSerialized = JSON.stringify(second);

      expect(firstSerialized).toBe(secondSerialized);
      expect(Buffer.byteLength(firstSerialized, "utf8")).toBeLessThan(
        CATALOG_BUDGET_BYTES
      );

      for (const tool of getMcpToolCatalog()) {
        expect(collectUnsortedKeyPaths(tool.inputSchema, tool.name)).toEqual(
          []
        );
      }

      expect(serializeMcpToolCatalog()).toBe(
        canonicalJsonStringify({ tools: getMcpToolCatalog() })
      );
    } finally {
      await harness.close();
    }
  });

  it("enforces explicit nullability by rejecting null on required and optional non-nullable fields", () => {
    expect(codeSearchInputSchema.safeParse({ query: null }).success).toBe(
      false
    );
    expect(
      codeSearchInputSchema.safeParse({ language: null, query: "test" }).success
    ).toBe(false);
    expect(
      codeSearchInputSchema.safeParse({ numResults: null, query: "test" })
        .success
    ).toBe(false);
    expect(
      webSearchInputSchema.safeParse({ numResults: null, query: "test" })
        .success
    ).toBe(false);
    expect(
      webFetchInputSchema.safeParse({
        maxCharacters: null,
        urls: ["https://example.com"],
      }).success
    ).toBe(false);
  });

  it("rejects invalid arguments before execution and returns actionable structured isError payloads (C27)", async () => {
    const harness = await createConnectedHarness();
    try {
      const unknownKeyResult = await harness.mcpClient.callTool({
        arguments: { url: "https://example.com" },
        name: "web_fetch",
      });
      expect(unknownKeyResult.isError).toBe(true);
      const unknownKeyPayload = parseErrorPayload(
        unknownKeyResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(unknownKeyPayload.success).toBe(false);
      expect(unknownKeyPayload.error.code).toBe("VALIDATION_ERROR");
      expect(unknownKeyPayload.error.retryable).toBe(true);
      expect(unknownKeyPayload.error.message).toContain('did you mean "urls"');
      expect(harness.clientMock.fetch).not.toHaveBeenCalled();

      const badUrlResult = await harness.mcpClient.callTool({
        arguments: {
          urls: ["file:///etc/passwd", "https://user:pass@example.com/secret"],
        },
        name: "web_fetch",
      });
      expect(badUrlResult.isError).toBe(true);
      const badUrlPayload = parseErrorPayload(
        badUrlResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(badUrlPayload.error.code).toBe("VALIDATION_ERROR");
      expect(badUrlPayload.error.retryable).toBe(true);
      expect(harness.clientMock.fetch).not.toHaveBeenCalled();

      const badSourceResult = await harness.mcpClient.callTool({
        arguments: { query: "createOpenSearch", sources: ["invalid-provider"] },
        name: "code_search",
      });
      expect(badSourceResult.isError).toBe(true);
      const badSourcePayload = parseErrorPayload(
        badSourceResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(badSourcePayload.error.code).toBe("VALIDATION_ERROR");
      expect(badSourcePayload.error.message).toContain("exa-code");
      expect(badSourcePayload.error.message).toContain("sourcegraph");
      expect(harness.clientMock.codeSearch).not.toHaveBeenCalled();

      const controlCharQueryResult = await harness.mcpClient.callTool({
        arguments: { query: "foo\u0000bar", useRegexp: true },
        name: "code_search",
      });
      expect(controlCharQueryResult.isError).toBe(true);
      const controlCharPayload = parseErrorPayload(
        controlCharQueryResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(controlCharPayload.error.code).toBe("VALIDATION_ERROR");
      expect(controlCharPayload.error.message).toContain("control");
      expect(harness.clientMock.codeSearch).not.toHaveBeenCalled();

      const overlongQueryResult = await harness.mcpClient.callTool({
        arguments: { query: "a".repeat(1001), useRegexp: true },
        name: "code_search",
      });
      expect(overlongQueryResult.isError).toBe(true);
      const overlongPayload = parseErrorPayload(
        overlongQueryResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(overlongPayload.error.code).toBe("VALIDATION_ERROR");
      expect(harness.clientMock.codeSearch).not.toHaveBeenCalled();

      const incompatibleResult = await harness.mcpClient.callTool({
        arguments: {
          query: "createOpenSearch",
          repo: "minpeter/opensearch",
          sources: ["exa-code"],
        },
        name: "code_search",
      });
      expect(incompatibleResult.isError).toBe(true);
      const incompatiblePayload = parseErrorPayload(
        incompatibleResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(incompatiblePayload.error.code).toBe("VALIDATION_ERROR");
      expect(incompatiblePayload.error.message).toContain("exa-code");
      expect(harness.clientMock.codeSearch).not.toHaveBeenCalled();

      const emptyQueryResult = await harness.mcpClient.callTool({
        arguments: { query: "   " },
        name: "web_search",
      });
      expect(emptyQueryResult.isError).toBe(true);
      const emptyQueryPayload = parseErrorPayload(
        emptyQueryResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(emptyQueryPayload.error.code).toBe("VALIDATION_ERROR");
      expect(harness.clientMock.search).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("sanitizes ANSI and bidi sequences and truncates echoed untrusted keys (C30)", async () => {
    const harness = await createConnectedHarness();
    try {
      const poisonedKey = `\u001B[31m\u202E${"x".repeat(80)}`;
      const result = await harness.mcpClient.callTool({
        arguments: { [poisonedKey]: "val", query: "hello" },
        name: "web_search",
      });
      expect(result.isError).toBe(true);
      const payload = parseErrorPayload(
        result as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(payload.error.message).not.toContain("\u001B");
      expect(payload.error.message).not.toContain("\u202E");
      expect(payload.error.message).toContain("...");

      const protoKeyResult = await harness.mcpClient.callTool({
        arguments: { constructor: "evil", query: "hello" },
        name: "web_search",
      });
      expect(protoKeyResult.isError).toBe(true);
      const protoKeyPayload = parseErrorPayload(
        protoKeyResult as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(protoKeyPayload.error.code).toBe("VALIDATION_ERROR");
      expect(protoKeyPayload.error.message).toContain('"constructor"');
      expect(protoKeyPayload.error.message).not.toContain("did you mean");
      expect(protoKeyPayload.error.message).not.toContain("native code");
    } finally {
      await harness.close();
    }
  });

  it("forwards valid remote RE2/Sourcegraph regexes and surfaces provider regex errors cleanly", async () => {
    const harness = await createConnectedHarness();
    try {
      const re2Queries = ["(?i)todo", "foo\\-bar", "(?P<n>a)", "interface{}"];
      for (const query of re2Queries) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential verification of distinct queries
        const result = await harness.mcpClient.callTool({
          arguments: { query, useRegexp: true },
          name: "code_search",
        });
        expect(result.isError).toBeUndefined();
        expect(harness.clientMock.codeSearch).toHaveBeenCalledWith(query, {
          numResults: 10,
          useRegexp: true,
        });
      }
    } finally {
      await harness.close();
    }

    const providerRegexError = Object.assign(
      new Error("invalid regexp syntax: missing closing ]"),
      { status: 400 }
    );
    const errorHarness = await createConnectedHarness({
      codeSearch: vi.fn().mockRejectedValue(providerRegexError),
    });
    try {
      const result = await errorHarness.mcpClient.callTool({
        arguments: { query: "[unclosed", useRegexp: true },
        name: "code_search",
      });
      expect(result.isError).toBe(true);
      const payload = parseErrorPayload(
        result as {
          content: { text?: string; type: string }[];
          isError?: boolean;
        }
      );
      expect(payload.error.code).toBe("VALIDATION_ERROR");
      expect(payload.error.retryable).toBe(true);
      expect(payload.error.message).toContain("invalid regexp syntax");
    } finally {
      await errorHarness.close();
    }
  });

  it("returns MCP InvalidParams (-32602) for unknown tool names", async () => {
    const harness = await createConnectedHarness();
    try {
      await expect(
        harness.mcpClient.callTool({
          arguments: { query: "hello" },
          name: "nonexistent_tool",
        })
      ).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
      });
    } finally {
      await harness.close();
    }
  });

  it("executes valid tool calls and omits audit echo / structuredContent", async () => {
    const harness = await createConnectedHarness();
    try {
      const searchResult = await harness.mcpClient.callTool({
        arguments: { numResults: 3, query: "  typescript  " },
        name: "web_search",
      });
      expect(searchResult.isError).toBeUndefined();
      expect(searchResult).not.toHaveProperty("structuredContent");
      expect(harness.clientMock.search).toHaveBeenCalledWith("typescript", 3);

      const codeResult = await harness.mcpClient.callTool({
        arguments: {
          query: "createOpenSearch",
          sources: ["grep", "grep"],
        },
        name: "code_search",
      });
      expect(codeResult.isError).toBeUndefined();
      expect(harness.clientMock.codeSearch).toHaveBeenCalledWith(
        "createOpenSearch",
        {
          numResults: 10,
          sources: ["grep"],
        }
      );

      const fetchResult = await harness.mcpClient.callTool({
        arguments: {
          maxCharacters: 4000,
          urls: ["https://example.com/article"],
        },
        name: "web_fetch",
      });
      expect(fetchResult.isError).toBeUndefined();
      expect(harness.clientMock.fetch).toHaveBeenCalledWith(
        ["https://example.com/article"],
        { maxCharacters: 4000 }
      );
    } finally {
      await harness.close();
    }
  });

  it("classifies execution errors with honest retryable flags and stable error codes", () => {
    const noResultsResponse = createToolErrorResponse(
      "web_search",
      "Search",
      new SearchExecutionError("No Results", false)
    );
    expect(noResultsResponse.isError).toBe(true);
    const noResults = parseErrorPayload(noResultsResponse);
    expect(noResults.error.code).toBe("NOT_FOUND");
    expect(noResults.error.retryable).toBe(false);

    const transientSearch = parseErrorPayload(
      createToolErrorResponse(
        "web_search",
        "Search",
        new SearchExecutionError("Search failed across all engines", true)
      )
    );
    expect(transientSearch.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(transientSearch.error.retryable).toBe(true);

    const blockedSearch = parseErrorPayload(
      createToolErrorResponse(
        "web_search",
        "Search",
        new SearchExecutionError("All search engines failed: blocked", false)
      )
    );
    expect(blockedSearch.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(blockedSearch.error.retryable).toBe(false);

    const rateLimited = parseErrorPayload(
      createToolErrorResponse(
        "web_search",
        "Search",
        new SearchEngineError("Brave", "transient", "Too many requests", {
          status: 429,
        })
      )
    );
    expect(rateLimited.error.code).toBe("RATE_LIMITED");
    expect(rateLimited.error.retryable).toBe(true);

    const noProvider = parseErrorPayload(
      createToolErrorResponse(
        "web_fetch",
        "Fetch",
        new NoFetchProviderError("https://example.com")
      )
    );
    expect(noProvider.error.code).toBe("AUTH_SCOPE_DENIED");
    expect(noProvider.error.retryable).toBe(false);

    const timeout = parseErrorPayload(
      createToolErrorResponse(
        "web_fetch",
        "Fetch",
        new DOMException("The operation timed out", "TimeoutError")
      )
    );
    expect(timeout.error.code).toBe("UPSTREAM_TIMEOUT");
    expect(timeout.error.retryable).toBe(true);

    const fetchNetworkTypeError = parseErrorPayload(
      createToolErrorResponse(
        "web_fetch",
        "Fetch",
        new TypeError("fetch failed")
      )
    );
    expect(fetchNetworkTypeError.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetchNetworkTypeError.error.retryable).toBe(true);

    const urlWith403 = parseErrorPayload(
      createToolErrorResponse(
        "web_fetch",
        "Fetch",
        new Error("Failed to fetch https://example.com/posts/403-guide")
      )
    );
    expect(urlWith403.error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(urlWith403.error.retryable).toBe(true);

    const explicitStatus403 = parseErrorPayload(
      createToolErrorResponse(
        "web_fetch",
        "Fetch",
        Object.assign(new Error("Access denied"), { statusCode: 403 })
      )
    );
    expect(explicitStatus403.error.code).toBe("AUTH_SCOPE_DENIED");
    expect(explicitStatus403.error.retryable).toBe(false);

    const explicitStatus429 = parseErrorPayload(
      createToolErrorResponse(
        "code_search",
        "Code search",
        Object.assign(new Error("Slow down"), { status: 429 })
      )
    );
    expect(explicitStatus429.error.code).toBe("RATE_LIMITED");
    expect(explicitStatus429.error.retryable).toBe(true);
  });
});

import type { ToolExecutionOptions } from "ai";
import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";
import {
  createOpenSearchTools,
  OpenSearchToolValidationError,
  toCanonicalInputJsonSchema,
} from "../index.ts";

const CODEX_COMPACTION_THRESHOLD_BYTES = 5000;
const CATALOG_BUDGET_BYTES = 6000;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
const NEGATIVE_BOUNDARY_PATTERN = /Do not use/u;

const executionOptions: ToolExecutionOptions<unknown> = {
  context: undefined,
  messages: [],
  toolCallId: "conformance-test",
};

function createFakeClient() {
  return {
    codeSearch: vi.fn().mockResolvedValue([]),
    fetch: vi.fn().mockResolvedValue([]),
    search: vi.fn().mockResolvedValue([]),
    searchStream: vi.fn(),
  };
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
      violations.push(`${path}.${key} must include a parameter description`);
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

describe("AI SDK tool schema conformance", () => {
  it("emits closed object schemas with parameter descriptions, honest required, and byte-stable serialization", async () => {
    const tools = createOpenSearchTools({ client: createFakeClient() });
    const entries = Object.entries(tools);

    let totalCatalogBytes = 0;

    for (const [name, tool] of entries) {
      expect(name).toMatch(TOOL_NAME_PATTERN);
      expect(tool.description).toMatch(NEGATIVE_BOUNDARY_PATTERN);
      expect(tool.description.length).toBeLessThan(700);

      const canonical = toCanonicalInputJsonSchema(tool.inputSchema);
      const canonicalSecond = toCanonicalInputJsonSchema(tool.inputSchema);
      const canonicalJson = JSON.stringify(canonical);

      expect(canonicalJson).toBe(JSON.stringify(canonicalSecond));
      expect(canonical.$schema).toBe(
        "https://json-schema.org/draft/2020-12/schema"
      );
      expect(canonical.type).toBe("object");
      expect(collectSchemaViolations(canonical, `${name}.canonical`)).toEqual(
        []
      );

      // biome-ignore lint/performance/noAwaitInLoops: sequential verification of 3 static tool schemas
      const aiSdkJsonSchema = (await asSchema(tool.inputSchema)
        .jsonSchema) as Record<string, unknown>;
      expect(aiSdkJsonSchema.type).toBe("object");
      expect(collectSchemaViolations(aiSdkJsonSchema, `${name}.aiSdk`)).toEqual(
        []
      );

      const schemaBytes = Buffer.byteLength(canonicalJson, "utf8");
      expect(schemaBytes).toBeLessThan(CODEX_COMPACTION_THRESHOLD_BYTES);
      expect(schemaBytes).toBeLessThan(2000);
      totalCatalogBytes +=
        schemaBytes + Buffer.byteLength(tool.description, "utf8");
    }

    expect(totalCatalogBytes).toBeLessThan(CATALOG_BUDGET_BYTES);

    expect(
      toCanonicalInputJsonSchema(tools.code_search.inputSchema).required
    ).toEqual(["query"]);
    expect(
      toCanonicalInputJsonSchema(tools.web_search.inputSchema).required
    ).toEqual(["query"]);
    expect(
      toCanonicalInputJsonSchema(tools.web_fetch.inputSchema).required
    ).toEqual(["urls"]);
  });

  it("enforces explicit nullability and rejects unknown properties on web_fetch, web_search, and code_search", () => {
    const tools = createOpenSearchTools({ client: createFakeClient() });

    expect(
      tools.web_fetch.inputSchema.safeParse({
        extra: true,
        urls: ["https://example.com"],
      }).success
    ).toBe(false);
    expect(
      tools.web_fetch.inputSchema.safeParse({
        maxCharacters: null,
        urls: ["https://example.com"],
      }).success
    ).toBe(false);
    expect(
      tools.web_search.inputSchema.safeParse({
        numResults: null,
        query: "test",
      }).success
    ).toBe(false);
    expect(
      tools.code_search.inputSchema.safeParse({
        language: null,
        query: "test",
      }).success
    ).toBe(false);
  });

  it("validates arguments inside execute() before calling the client and throws actionable OpenSearchToolValidationError (C27)", async () => {
    const client = createFakeClient();
    const tools = createOpenSearchTools({ client });

    await expect(
      tools.web_search.execute(
        { max_results: 5, query: "test" } as unknown as { query: string },
        executionOptions
      )
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining('did you mean "numResults"'),
      retryable: true,
    });
    expect(client.search).not.toHaveBeenCalled();

    await expect(
      tools.web_fetch.execute(
        { urls: ["file:///etc/passwd", "https://user:pass@example.com"] },
        executionOptions
      )
    ).rejects.toBeInstanceOf(OpenSearchToolValidationError);
    expect(client.fetch).not.toHaveBeenCalled();

    await expect(
      tools.code_search.execute(
        {
          query: "createOpenSearch",
          sources: ["bad-source" as "grep"],
        },
        executionOptions
      )
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("exa-code"),
      retryable: true,
    });
    expect(client.codeSearch).not.toHaveBeenCalled();

    await expect(
      tools.code_search.execute(
        { query: "foo\u0000bar", useRegexp: true },
        executionOptions
      )
    ).rejects.toBeInstanceOf(OpenSearchToolValidationError);
    expect(client.codeSearch).not.toHaveBeenCalled();

    await expect(
      tools.code_search.execute(
        { query: "a".repeat(1001), useRegexp: true },
        executionOptions
      )
    ).rejects.toBeInstanceOf(OpenSearchToolValidationError);
    expect(client.codeSearch).not.toHaveBeenCalled();

    await expect(
      tools.code_search.execute(
        {
          path: "src/",
          query: "createOpenSearch",
          sources: ["exa-code"],
        },
        executionOptions
      )
    ).rejects.toBeInstanceOf(OpenSearchToolValidationError);
    expect(client.codeSearch).not.toHaveBeenCalled();

    await expect(
      tools.web_search.execute({ query: "   " }, executionOptions)
    ).rejects.toBeInstanceOf(OpenSearchToolValidationError);
    expect(client.search).not.toHaveBeenCalled();
  });

  it("trims queries and deduplicates sources before invoking the client", async () => {
    const client = createFakeClient();
    const tools = createOpenSearchTools({ client });

    await tools.web_search.execute(
      { numResults: 3, query: "  node 22 release  " },
      executionOptions
    );
    expect(client.search).toHaveBeenCalledWith("node 22 release", 3);

    await tools.code_search.execute(
      { query: "  createOpenSearch  ", sources: ["grep", "grep", "github"] },
      executionOptions
    );
    expect(client.codeSearch).toHaveBeenCalledWith("createOpenSearch", {
      numResults: 10,
      sources: ["grep", "github"],
    });
  });

  it("sanitizes ANSI and bidi control sequences in echoed unknown keys (C30)", async () => {
    const client = createFakeClient();
    const tools = createOpenSearchTools({ client });
    const poisonedKey = `\u001B[31m\u202E${"a".repeat(80)}`;

    let caught: unknown;
    try {
      await tools.web_search.execute(
        { [poisonedKey]: 1, query: "hello" } as unknown as { query: string },
        executionOptions
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OpenSearchToolValidationError);
    const validationError = caught as OpenSearchToolValidationError;
    expect(validationError.message).not.toContain("\u001B");
    expect(validationError.message).not.toContain("\u202E");
    expect(validationError.message).toContain("...");

    let protoCaught: unknown;
    try {
      await tools.web_search.execute(
        { constructor: "evil", query: "hello" } as unknown as { query: string },
        executionOptions
      );
    } catch (error) {
      protoCaught = error;
    }

    expect(protoCaught).toBeInstanceOf(OpenSearchToolValidationError);
    const protoError = protoCaught as OpenSearchToolValidationError;
    expect(protoError.message).toContain('"constructor"');
    expect(protoError.message).not.toContain("did you mean");
    expect(protoError.message).not.toContain("native code");
  });

  it("forwards valid remote RE2/Sourcegraph regexes with useRegexp: true", async () => {
    const client = createFakeClient();
    const tools = createOpenSearchTools({ client });
    const re2Queries = ["(?i)todo", "foo\\-bar", "(?P<n>a)", "interface{}"];

    for (const query of re2Queries) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential verification of distinct queries
      await tools.code_search.execute(
        { query, useRegexp: true },
        executionOptions
      );
      expect(client.codeSearch).toHaveBeenCalledWith(query, {
        numResults: 10,
        useRegexp: true,
      });
    }
  });
});

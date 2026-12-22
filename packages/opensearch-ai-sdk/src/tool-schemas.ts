import { z } from "zod";

export const DEFAULT_CODE_SEARCH_RESULT_COUNT = 10;
export const DEFAULT_SEARCH_RESULT_COUNT = 5;
export const MAX_CODE_SEARCH_QUERY_LENGTH = 1000;
export const MAX_CODE_SEARCH_RESULTS = 30;
export const MAX_FETCH_URLS = 10;
export const MAX_SEARCH_RESULTS = 15;

const HTTP_PROTOCOL_PATTERN = /^https?$/u;
const HAS_CONTROL_CHAR_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional rejection of ASCII control characters in query strings
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

export const CODE_SEARCH_PROVIDER_NAMES = [
  "exa-code",
  "github",
  "grep",
  "sourcegraph",
] as const;

const SEARCH_ENGINE_NAMES = [
  "Brave",
  "BrightData",
  "DataForSEO",
  "DuckDuckGo",
  "Exa",
  "Firecrawl",
  "Google",
  "Jina",
  "Kagi",
  "Linkup",
  "Mojeek",
  "Ollama",
  "Parallel",
  "Perplexity",
  "ScrapingBee",
  "SearchAPI",
  "SearxNG",
  "SerpAPI",
  "Serper",
  "Tavily",
  "TinyFish",
  "Valyu",
  "You",
] as const;

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

const searchResultCountSchema = z.int().min(1).max(MAX_SEARCH_RESULTS);
const codeSearchResultCountSchema = z.int().min(1).max(MAX_CODE_SEARCH_RESULTS);

const httpUrlSchema = z.url({ protocol: HTTP_PROTOCOL_PATTERN }).refine(
  (value) => {
    try {
      const parsed = new URL(value);
      return parsed.username === "" && parsed.password === "";
    } catch {
      return false;
    }
  },
  { message: "URL must use HTTP or HTTPS without userinfo credentials." }
);

export const codeSearchInputSchema = z
  .strictObject({
    language: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional programming language filter, for example TypeScript or Go."
      ),
    numResults: codeSearchResultCountSchema
      .optional()
      .describe(
        "Maximum file-level results to return (integer 1-30, default: 10)."
      ),
    path: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional file path or provider-supported path pattern, for example src/server/."
      ),
    query: z
      .string()
      .trim()
      .min(1)
      .max(MAX_CODE_SEARCH_QUERY_LENGTH)
      .refine((value) => !HAS_CONTROL_CHAR_PATTERN.test(value), {
        message: "query must not contain ASCII control characters.",
      })
      .describe(
        "Code, symbol, API, error text, or regular-expression query (non-empty)."
      ),
    repo: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional repository filter in owner/repo format, for example vercel/ai."
      ),
    sources: z
      .array(z.enum(CODE_SEARCH_PROVIDER_NAMES))
      .min(1)
      .optional()
      .describe(
        "Optional code search providers to query (allowed: exa-code, github, grep, sourcegraph). Defaults to all configured providers."
      ),
    useRegexp: z
      .boolean()
      .optional()
      .describe(
        "Set true to interpret query as a regular expression where supported (default: false)."
      ),
  })
  .superRefine((input, ctx) => {
    if (
      input.sources?.every((source) => source === "exa-code") &&
      (input.repo !== undefined ||
        input.path !== undefined ||
        input.useRegexp === true)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "exa-code does not support repo, path, or useRegexp filters; omit sources or include github, grep, or sourcegraph.",
        path: ["sources"],
      });
    }
  });

export const webSearchInputSchema = z.strictObject({
  numResults: searchResultCountSchema
    .optional()
    .describe("Maximum search results to return (integer 1-15, default: 5)."),
  query: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Natural language web search query describing the topic, fact, or ideal page (non-empty)."
    ),
});

export const webFetchInputSchema = z.strictObject({
  maxCharacters: z
    .int()
    .min(1)
    .optional()
    .describe(
      "Maximum characters of extracted markdown to return per page (positive integer, default: 12000)."
    ),
  urls: z
    .array(httpUrlSchema)
    .min(1)
    .max(MAX_FETCH_URLS)
    .describe(
      "One to ten public HTTP/HTTPS URLs to fetch as markdown (batch multiple URLs in one call; no userinfo credentials)."
    ),
});

const codeSearchMatchSchema = z.object({
  lineEnd: z.number().optional(),
  lineStart: z.number().optional(),
  snippet: z.string(),
});

const codeSearchResultSchema = z.object({
  language: z.string().optional(),
  license: z.string().optional(),
  matches: z.array(codeSearchMatchSchema),
  path: z.string(),
  provider: z.enum(CODE_SEARCH_PROVIDER_NAMES),
  repo: z.string(),
  url: z.string(),
});

const webSearchResultSchema = z.object({
  engine: z.enum(SEARCH_ENGINE_NAMES),
  snippet: z.string(),
  title: z.string(),
  url: z.string(),
});

const webFetchResultSchema = z.object({
  content: z.string(),
  length: z.number(),
  title: z.string(),
  url: z.string(),
});

export const codeSearchOutputSchema = z.array(codeSearchResultSchema);
export const webSearchOutputSchema = z.array(webSearchResultSchema);
export const webFetchOutputSchema = z.array(webFetchResultSchema);

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([leftKey], [rightKey]) => compareStrings(leftKey, rightKey));
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      result[key] = canonicalizeJsonValue(entryValue);
    }
    return result;
  }
  return value;
}

export function toCanonicalInputJsonSchema(
  schema: z.ZodType
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    io: "input",
    target: "draft-2020-12",
  });
  return canonicalizeJsonValue(jsonSchema) as Record<string, unknown>;
}

export interface CodeSearchInput {
  readonly language?: string;
  readonly numResults?: number;
  readonly path?: string;
  readonly query: string;
  readonly repo?: string;
  readonly sources?: readonly (typeof CODE_SEARCH_PROVIDER_NAMES)[number][];
  readonly useRegexp?: boolean;
}

export interface WebSearchInput {
  readonly numResults?: number;
  readonly query: string;
}

export interface WebFetchInput {
  readonly maxCharacters?: number;
  readonly urls: readonly string[];
}

export type CodeSearchResult = z.infer<typeof codeSearchResultSchema>;
export type WebSearchResult = z.infer<typeof webSearchResultSchema>;
export type WebFetchResult = z.infer<typeof webFetchResultSchema>;

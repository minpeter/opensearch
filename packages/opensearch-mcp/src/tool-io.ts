import type {
  CodeSearchOptions,
  CodeSearchProviderName,
  CodeSearchResult,
  FetchResult,
} from "@minpeter/opensearch";
import {
  CODE_SEARCH_PROVIDER_NAMES,
  NoFetchProviderError,
  SearchEngineError,
  SearchExecutionError,
} from "@minpeter/opensearch";
import { z } from "zod";

const textContentType = "text" as const;
export const MAX_FETCH_URLS = 10;
export const DEFAULT_CODE_SEARCH_RESULT_COUNT = 10;
export const DEFAULT_SEARCH_RESULT_COUNT = 5;
export const MAX_CODE_SEARCH_QUERY_LENGTH = 1000;
export const MAX_CODE_SEARCH_RESULTS = 30;
export const MAX_SEARCH_RESULTS = 15;
const MAX_ECHO_LENGTH = 40;
const MAX_ERROR_MESSAGE_LENGTH = 400;

const HTTP_PROTOCOL_PATTERN = /^https?$/u;
const ANSI_ESCAPE_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of terminal escape and control sequences
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-9;?]*[ -/]*[@-~])/gu;
const BIDI_AND_ZERO_WIDTH_PATTERN =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of ASCII control characters from untrusted text
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
const HAS_CONTROL_CHAR_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional rejection of ASCII control characters in query strings
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/gu;
const URL_PATTERN = /https?:\/\/\S+/giu;
const EXPLICIT_HTTP_STATUS_PATTERN =
  /\b(?:http|status(?:\s+code)?)\s*[:=]?\s*(?<status>\d{3})\b/iu;

const RATE_LIMIT_PATTERN =
  /\b(?:rate[- ]?limit(?:ed)?|too many requests|quota)\b/iu;
const AUTH_ERROR_PATTERN =
  /\b(?:unauthorized|forbidden|requires a token|api key|github_token|gh_token)\b/iu;
const TIMEOUT_ERROR_PATTERN =
  /\b(?:timeout|timed out|abort(?:ed)?|etimedout)\b/iu;
const NOT_FOUND_PATTERN = /\b(?:not found|no results)\b/iu;
const BLOCKED_ERROR_PATTERN = /\b(?:blocked|captcha|cloudflare)\b/iu;

const TIMEOUT_ERROR_CODES = new Set([
  "ABORT_ERR",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);
const NETWORK_UNAVAILABLE_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_SOCKET",
]);

const UNKNOWN_KEY_SUGGESTIONS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  code_search: {
    count: "numResults",
    lang: "language",
    limit: "numResults",
    max_results: "numResults",
    maxResults: "numResults",
    provider: "sources",
    providers: "sources",
    q: "query",
    regex: "useRegexp",
    regexp: "useRegexp",
    repository: "repo",
    source: "sources",
  },
  web_fetch: {
    max_characters: "maxCharacters",
    maxChars: "maxCharacters",
    maxLength: "maxCharacters",
    url: "urls",
  },
  web_search: {
    count: "numResults",
    limit: "numResults",
    maxResults: "numResults",
    q: "query",
  },
};

export type ToolErrorCode =
  | "AUTH_SCOPE_DENIED"
  | "CONFLICT"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_UNAVAILABLE"
  | "VALIDATION_ERROR";

export interface ToolValidationIssue {
  readonly message: string;
  readonly path: string;
}

export interface StructuredToolError {
  readonly code: ToolErrorCode;
  readonly issues?: readonly ToolValidationIssue[];
  readonly message: string;
  readonly retry_hint: string;
  readonly retryable: boolean;
}

export interface StructuredToolErrorPayload {
  readonly error: StructuredToolError;
  readonly success: false;
}

export interface McpToolTextResponse {
  content: { text: string; type: "text" }[];
  isError?: true;
  [key: string]: unknown;
}

export interface SearchToolResultItem {
  engine: string;
  snippet: string;
  title: string;
  url: string;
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

export type CodeSearchInput = z.infer<typeof codeSearchInputSchema>;

export const webSearchInputSchema = z.strictObject({
  max_results: searchResultCountSchema
    .optional()
    .describe(
      "Deprecated alias for numResults; maximum search results to return (integer 1-15, default: 5). Prefer numResults."
    ),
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

export type WebSearchInput = z.infer<typeof webSearchInputSchema>;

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

export type WebFetchInput = z.infer<typeof webFetchInputSchema>;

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

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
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

export function sanitizeUntrustedText(
  value: string,
  maxLength = MAX_ERROR_MESSAGE_LENGTH
): string {
  const stripped = value
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(BIDI_AND_ZERO_WIDTH_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, "")
    .replace(WHITESPACE_COLLAPSE_PATTERN, " ")
    .trim();

  if (stripped.length <= maxLength) {
    return stripped;
  }
  return `${stripped.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function getCodeSearchOptions(
  input: CodeSearchInput
): CodeSearchOptions {
  const uniqueSources: CodeSearchProviderName[] | undefined = input.sources
    ? [...new Set(input.sources)]
    : undefined;

  return {
    ...(input.language ? { language: input.language } : {}),
    numResults: input.numResults ?? DEFAULT_CODE_SEARCH_RESULT_COUNT,
    ...(input.path ? { path: input.path } : {}),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(uniqueSources ? { sources: uniqueSources } : {}),
    ...(input.useRegexp === undefined ? {} : { useRegexp: input.useRegexp }),
  };
}

export function createCodeSearchToolResult(
  results: readonly CodeSearchResult[]
) {
  return {
    content: results.map((result) => ({
      text: formatCodeSearchResult(result),
      type: textContentType,
    })),
  };
}

function formatCodeSearchResult(result: CodeSearchResult): string {
  const metadata = [
    `Repository: ${result.repo}`,
    `Path: ${result.path}`,
    `URL: ${result.url}`,
    `Provider: ${result.provider}`,
    ...(result.language ? [`Language: ${result.language}`] : []),
    ...(result.license ? [`License: ${result.license}`] : []),
  ];
  const matches = result.matches.flatMap((match) => {
    const lineLabel = formatLineLabel(match.lineStart, match.lineEnd);
    return ["", ...(lineLabel ? [lineLabel] : []), match.snippet];
  });
  return [...metadata, ...matches].join("\n");
}

function formatLineLabel(
  lineStart: number | undefined,
  lineEnd: number | undefined
): string | undefined {
  if (lineStart === undefined) {
    return;
  }
  return lineEnd && lineEnd !== lineStart
    ? `Lines ${lineStart}-${lineEnd}:`
    : `Line ${lineStart}:`;
}

export function createSearchContent(
  query: string,
  results: SearchToolResultItem[]
): string {
  const lines = results.map((result) =>
    [
      `Title: ${result.title}`,
      `URL: ${result.url}`,
      `Highlights: ${result.snippet}`,
      `Source: ${result.engine}`,
    ].join("\n")
  );

  return `Returned ${results.length} search results for "${query}".\n\n${lines.join("\n\n")}`;
}

export function createSearchToolResult(
  query: string,
  results: SearchToolResultItem[]
) {
  return {
    content: [
      { text: createSearchContent(query, results), type: textContentType },
    ],
  };
}

export function getSearchResultCount(input: WebSearchInput): number {
  return input.numResults ?? input.max_results ?? DEFAULT_SEARCH_RESULT_COUNT;
}

export function getFetchMaxCharacters(
  input: WebFetchInput
): number | undefined {
  return input.maxCharacters;
}

function createFetchContentBlock(result: FetchResult): string {
  const title = result.title || result.url;

  return `Title: ${title}\nURL: ${result.url}\nLength: ${result.length}\n\n${result.content}`;
}

export function createFetchToolResult(results: FetchResult | FetchResult[]) {
  const normalizedResults = Array.isArray(results) ? results : [results];
  const [firstResult] = normalizedResults;

  if (!firstResult) {
    throw new Error("Fetch returned no results");
  }

  if (normalizedResults.length === 1) {
    return {
      content: [
        {
          text: createFetchContentBlock(firstResult),
          type: textContentType,
        },
      ],
    };
  }

  return {
    content: [
      {
        text: `Fetched ${normalizedResults.length} URLs. Each block below contains source metadata followed by extracted markdown.`,
        type: textContentType,
      },
      ...normalizedResults.map((result) => ({
        text: createFetchContentBlock(result),
        type: textContentType,
      })),
    ],
  };
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "$";
  }
  return path.map((segment) => String(segment)).join(".");
}

function formatValidationIssue(
  toolName: string,
  issue: z.core.$ZodIssue
): ToolValidationIssue {
  const path = formatIssuePath(issue.path);

  if (issue.code === "unrecognized_keys") {
    const suggestions = Object.hasOwn(UNKNOWN_KEY_SUGGESTIONS, toolName)
      ? UNKNOWN_KEY_SUGGESTIONS[toolName]
      : undefined;
    const hints = issue.keys.map((rawKey) => {
      const safeKey = sanitizeUntrustedText(rawKey, MAX_ECHO_LENGTH);
      const suggestion =
        suggestions && Object.hasOwn(suggestions, rawKey)
          ? suggestions[rawKey]
          : undefined;
      return suggestion
        ? `"${safeKey}" (did you mean "${suggestion}"?)`
        : `"${safeKey}"`;
    });
    return {
      message: `Unknown parameter(s): ${hints.join(", ")}.`,
      path,
    };
  }

  if (issue.code === "invalid_value" && path.startsWith("sources")) {
    return {
      message: `Invalid code search provider. Allowed values: ${CODE_SEARCH_PROVIDER_NAMES.join(", ")}.`,
      path,
    };
  }

  return {
    message: sanitizeUntrustedText(issue.message, 200),
    path,
  };
}

function buildValidationRetryHint(
  toolName: string,
  issues: readonly ToolValidationIssue[]
): string {
  const paths = new Set(issues.map((issue) => issue.path));
  if (toolName === "code_search") {
    if (
      [...paths].some(
        (path) => path === "sources" || path.startsWith("sources.")
      )
    ) {
      return `Fix sources using allowed providers (${CODE_SEARCH_PROVIDER_NAMES.join(", ")}), or omit sources to query all configured providers.`;
    }
    return "Provide a non-empty query string and valid optional filters (numResults: 1-30, repo, path, language, useRegexp, sources). Remove unknown keys and retry.";
  }

  if (toolName === "web_search") {
    return "Provide a non-empty query string and optional integer numResults between 1 and 15. Remove unknown keys and retry.";
  }

  return `Provide 1-${MAX_FETCH_URLS} public HTTP/HTTPS URLs without credentials in urls, and optional positive integer maxCharacters. Remove unknown keys and retry.`;
}

export function createValidationErrorResponse(
  toolName: string,
  error: z.ZodError
): McpToolTextResponse {
  const issues = error.issues.map((issue) =>
    formatValidationIssue(toolName, issue)
  );
  const summary = issues
    .map((issue) =>
      issue.path === "$" ? issue.message : `${issue.path}: ${issue.message}`
    )
    .join("; ");

  const payload: StructuredToolErrorPayload = {
    error: {
      code: "VALIDATION_ERROR",
      issues,
      message: `Invalid arguments for ${toolName}: ${summary}`,
      retry_hint: buildValidationRetryHint(toolName, issues),
      retryable: true,
    },
    success: false,
  };

  return {
    content: [{ text: JSON.stringify(payload), type: textContentType }],
    isError: true,
  };
}

export function validateToolArguments<TSchema extends z.ZodType>(
  toolName: string,
  schema: TSchema,
  rawArguments: unknown
):
  | { readonly data: z.infer<TSchema>; readonly ok: true }
  | { readonly errorResponse: McpToolTextResponse; readonly ok: false } {
  const inputObject = rawArguments === undefined ? {} : rawArguments;
  const parsed = schema.safeParse(inputObject);
  if (!parsed.success) {
    return {
      errorResponse: createValidationErrorResponse(toolName, parsed.error),
      ok: false,
    };
  }
  return { data: parsed.data, ok: true };
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const { message } = error;
    if (typeof message === "string") {
      return message;
    }
  }
  return String(error);
}

function classifySearchEngineError(
  error: SearchEngineError
): Omit<StructuredToolError, "message"> {
  if (error.status === 429) {
    return {
      code: "RATE_LIMITED",
      retry_hint:
        "Upstream search engine rate-limited the request. Wait briefly and retry.",
      retryable: true,
    };
  }
  if (error.status === 401 || error.status === 403) {
    return {
      code: "AUTH_SCOPE_DENIED",
      retry_hint: "Verify configured search provider credentials.",
      retryable: false,
    };
  }
  const isTransient = error.kind === "transient";
  return {
    code: "UPSTREAM_UNAVAILABLE",
    retry_hint: isTransient
      ? "Retry the search shortly."
      : "Rephrase the query or use an alternate search provider.",
    retryable: isTransient,
  };
}

function stripUrls(value: string): string {
  return value.replace(URL_PATTERN, " ");
}

function readHttpStatusFromObject(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as {
    readonly status?: unknown;
    readonly statusCode?: unknown;
  };
  for (const candidate of [record.status, record.statusCode]) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

function getHttpStatus(error: unknown): number | undefined {
  const direct = readHttpStatusFromObject(error);
  if (direct !== undefined) {
    return direct;
  }
  if (error instanceof Error && error.cause !== undefined) {
    return readHttpStatusFromObject(error.cause);
  }
  return undefined;
}

function readErrorCodeFromObject(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { code } = value as { readonly code?: unknown };
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function getErrorCode(error: unknown): string | undefined {
  const direct = readErrorCodeFromObject(error);
  if (direct !== undefined) {
    return direct;
  }
  if (error instanceof Error && error.cause !== undefined) {
    return readErrorCodeFromObject(error.cause);
  }
  return undefined;
}

function classifyHttpStatus(
  toolName: string,
  status: number
): Omit<StructuredToolError, "message"> {
  if (status === 400 || status === 422) {
    return {
      code: "VALIDATION_ERROR",
      retry_hint:
        toolName === "code_search"
          ? "Check query syntax (including regular expression syntax when useRegexp is true) and filters, then retry."
          : buildValidationRetryHint(toolName, []),
      retryable: true,
    };
  }
  if (status === 401 || status === 403) {
    return {
      code: "AUTH_SCOPE_DENIED",
      retry_hint:
        toolName === "code_search"
          ? "Omit 'github' from sources to use unauthenticated providers, or configure provider credentials."
          : "Access was denied by the target or provider. Check credentials or try a public source.",
      retryable: false,
    };
  }
  if (status === 404) {
    return {
      code: "NOT_FOUND",
      retry_hint:
        toolName === "web_fetch"
          ? "Verify the URL exists or discover the current URL with web_search."
          : "Broaden or rephrase the query and retry.",
      retryable: false,
    };
  }
  if (status === 408 || status === 504) {
    return {
      code: "UPSTREAM_TIMEOUT",
      retry_hint:
        toolName === "web_fetch"
          ? "Retry with fewer URLs or a smaller maxCharacters limit."
          : "Retry shortly or simplify the query.",
      retryable: true,
    };
  }
  if (status === 409) {
    return {
      code: "CONFLICT",
      retry_hint: "Inspect the upstream conflict and adjust the request.",
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      code: "RATE_LIMITED",
      retry_hint: "Wait briefly and retry, or reduce request volume.",
      retryable: true,
    };
  }
  if (status === 451) {
    return {
      code: "UPSTREAM_UNAVAILABLE",
      retry_hint:
        "The upstream source blocked automated access. Try a different URL or search for an alternative source.",
      retryable: false,
    };
  }
  return {
    code: "UPSTREAM_UNAVAILABLE",
    retry_hint:
      toolName === "web_fetch"
        ? "Retry shortly, verify the URL is publicly reachable, or try a different source."
        : "Upstream provider error. Retry shortly or narrow the request.",
    retryable: status >= 500,
  };
}

function classifyTypeError(
  toolName: string,
  error: TypeError
): Omit<StructuredToolError, "message"> {
  const errorCode = getErrorCode(error);
  if (
    errorCode === "ERR_INVALID_URL" ||
    error.message.startsWith("Fetch URL ")
  ) {
    return {
      code: "VALIDATION_ERROR",
      retry_hint: buildValidationRetryHint(toolName, []),
      retryable: true,
    };
  }
  if (errorCode && TIMEOUT_ERROR_CODES.has(errorCode)) {
    return {
      code: "UPSTREAM_TIMEOUT",
      retry_hint:
        toolName === "web_fetch"
          ? "Retry with fewer URLs or a smaller maxCharacters limit."
          : "Retry shortly or simplify the query.",
      retryable: true,
    };
  }
  return {
    code: "UPSTREAM_UNAVAILABLE",
    retry_hint:
      toolName === "web_fetch"
        ? "Network request failed while fetching URL. Retry shortly or verify the host is reachable."
        : "Upstream network request failed. Retry shortly.",
    retryable: true,
  };
}

function classifyNetworkErrorCode(
  toolName: string,
  errorCode: string | undefined
): Omit<StructuredToolError, "message"> | undefined {
  if (!errorCode) {
    return undefined;
  }
  if (TIMEOUT_ERROR_CODES.has(errorCode)) {
    return {
      code: "UPSTREAM_TIMEOUT",
      retry_hint:
        toolName === "web_fetch"
          ? "Retry with fewer URLs or a smaller maxCharacters limit."
          : "Retry shortly or simplify the query.",
      retryable: true,
    };
  }
  if (NETWORK_UNAVAILABLE_CODES.has(errorCode)) {
    return {
      code: "UPSTREAM_UNAVAILABLE",
      retry_hint:
        toolName === "web_fetch"
          ? "Network request failed while fetching URL. Retry shortly or verify the host is reachable."
          : "Upstream network request failed. Retry shortly.",
      retryable: true,
    };
  }
  return undefined;
}

function classifyKnownError(
  toolName: string,
  error: unknown,
  urlSafeMessage: string
): Omit<StructuredToolError, "message"> | undefined {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) =>
      formatValidationIssue(toolName, issue)
    );
    return {
      code: "VALIDATION_ERROR",
      issues,
      retry_hint: buildValidationRetryHint(toolName, issues),
      retryable: true,
    };
  }

  if (error instanceof NoFetchProviderError) {
    return {
      code: "AUTH_SCOPE_DENIED",
      retry_hint:
        "Configure a fetch provider credential (EXA_API_KEY, TINYFISH_API_KEY, or FIRECRAWL_API_KEY) or use the Node runtime.",
      retryable: false,
    };
  }

  if (error instanceof SearchExecutionError) {
    if (NOT_FOUND_PATTERN.test(urlSafeMessage)) {
      return {
        code: "NOT_FOUND",
        retry_hint:
          "No matching results were found. Broaden or rephrase the query, or try code_search for source code.",
        retryable: false,
      };
    }
    return {
      code: "UPSTREAM_UNAVAILABLE",
      retry_hint: error.retryable
        ? "Search providers experienced a transient failure. Retry shortly or narrow the query."
        : "Search providers blocked or rejected the request. Rephrase the query or check provider configuration.",
      retryable: error.retryable,
    };
  }

  if (error instanceof SearchEngineError) {
    return classifySearchEngineError(error);
  }

  const errorName = error instanceof Error ? error.name : "";
  if (errorName === "AbortError" || errorName === "TimeoutError") {
    return {
      code: "UPSTREAM_TIMEOUT",
      retry_hint:
        toolName === "web_fetch"
          ? "Retry with fewer URLs or a smaller maxCharacters limit."
          : "Retry shortly or simplify the query.",
      retryable: true,
    };
  }

  if (error instanceof TypeError) {
    return classifyTypeError(toolName, error);
  }

  const httpStatus = getHttpStatus(error);
  if (httpStatus !== undefined) {
    return classifyHttpStatus(toolName, httpStatus);
  }

  return classifyNetworkErrorCode(toolName, getErrorCode(error));
}

function classifyMessageError(
  toolName: string,
  errorName: string,
  urlSafeMessage: string
): Omit<StructuredToolError, "message"> {
  if (errorName === "CodeSearchConfigurationError") {
    if (AUTH_ERROR_PATTERN.test(urlSafeMessage)) {
      return {
        code: "AUTH_SCOPE_DENIED",
        retry_hint:
          "Omit 'github' from sources to use unauthenticated providers (exa-code, grep, sourcegraph), or configure GITHUB_TOKEN/GH_TOKEN.",
        retryable: false,
      };
    }
    return {
      code: "VALIDATION_ERROR",
      retry_hint:
        "Adjust sources or filters: exa-code does not support repo, path, or useRegexp. Omit sources or use grep, sourcegraph, or github.",
      retryable: true,
    };
  }

  const explicitStatusText =
    EXPLICIT_HTTP_STATUS_PATTERN.exec(urlSafeMessage)?.groups?.status;
  if (explicitStatusText) {
    const parsedStatus = Number.parseInt(explicitStatusText, 10);
    if (parsedStatus >= 100 && parsedStatus <= 599) {
      return classifyHttpStatus(toolName, parsedStatus);
    }
  }

  if (TIMEOUT_ERROR_PATTERN.test(urlSafeMessage)) {
    return {
      code: "UPSTREAM_TIMEOUT",
      retry_hint:
        toolName === "web_fetch"
          ? "Retry with fewer URLs or a smaller maxCharacters limit."
          : "Retry shortly or simplify the query.",
      retryable: true,
    };
  }

  if (RATE_LIMIT_PATTERN.test(urlSafeMessage)) {
    return {
      code: "RATE_LIMITED",
      retry_hint: "Wait briefly and retry, or reduce request volume.",
      retryable: true,
    };
  }

  if (AUTH_ERROR_PATTERN.test(urlSafeMessage)) {
    return {
      code: "AUTH_SCOPE_DENIED",
      retry_hint:
        toolName === "code_search"
          ? "Omit 'github' from sources to use unauthenticated providers, or configure provider credentials."
          : "Access was denied by the target or provider. Check credentials or try a public source.",
      retryable: false,
    };
  }

  if (NOT_FOUND_PATTERN.test(urlSafeMessage)) {
    return {
      code: "NOT_FOUND",
      retry_hint:
        toolName === "web_fetch"
          ? "Verify the URL exists or discover the current URL with web_search."
          : "Broaden or rephrase the query and retry.",
      retryable: false,
    };
  }

  if (BLOCKED_ERROR_PATTERN.test(urlSafeMessage)) {
    return {
      code: "UPSTREAM_UNAVAILABLE",
      retry_hint:
        "The upstream source blocked automated access. Try a different URL or search for an alternative source.",
      retryable: false,
    };
  }

  return {
    code: "UPSTREAM_UNAVAILABLE",
    retry_hint:
      toolName === "web_fetch"
        ? "Retry shortly, verify the URL is publicly reachable, or try a different source."
        : "Upstream provider error. Retry shortly or narrow the request.",
    retryable: true,
  };
}

function classifyExecutionError(
  toolName: string,
  error: unknown,
  sanitizedMessage: string
): Omit<StructuredToolError, "message"> {
  const urlSafeMessage = stripUrls(sanitizedMessage);
  const known = classifyKnownError(toolName, error, urlSafeMessage);
  if (known) {
    return known;
  }
  const errorName = error instanceof Error ? error.name : "";
  return classifyMessageError(toolName, errorName, urlSafeMessage);
}

export function createToolErrorResponse(
  toolName: string,
  action: string,
  error: unknown
): McpToolTextResponse {
  const sanitizedMessage = sanitizeUntrustedText(errorMessageOf(error));
  console.error(`[opensearch] ${toolName} failed: ${sanitizedMessage}`);

  const classified = classifyExecutionError(toolName, error, sanitizedMessage);
  const payload: StructuredToolErrorPayload = {
    error: {
      ...classified,
      message: `${action} failed: ${sanitizedMessage}`,
    },
    success: false,
  };

  return {
    content: [{ text: JSON.stringify(payload), type: textContentType }],
    isError: true,
  };
}

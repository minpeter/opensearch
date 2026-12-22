import type { ToolExecutionOptions } from "ai";
import type { z } from "zod";
import type {
  CodeSearchInput,
  CodeSearchResult,
  WebFetchInput,
  WebFetchResult,
  WebSearchInput,
  WebSearchResult,
} from "./tool-schemas.ts";
import {
  CODE_SEARCH_PROVIDER_NAMES,
  codeSearchInputSchema,
  codeSearchOutputSchema,
  DEFAULT_CODE_SEARCH_RESULT_COUNT,
  DEFAULT_SEARCH_RESULT_COUNT,
  MAX_FETCH_URLS,
  webFetchInputSchema,
  webFetchOutputSchema,
  webSearchInputSchema,
  webSearchOutputSchema,
} from "./tool-schemas.ts";

type CodeSearchProviderName = NonNullable<CodeSearchInput["sources"]>[number];

const MAX_ECHO_LENGTH = 40;
const ANSI_ESCAPE_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of terminal escape sequences
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-9;?]*[ -/]*[@-~])/gu;
const BIDI_AND_ZERO_WIDTH_PATTERN =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of ASCII control characters from untrusted text
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/gu;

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
    max_results: "numResults",
    maxResults: "numResults",
    q: "query",
  },
};

export interface ToolValidationIssue {
  readonly message: string;
  readonly path: string;
}

export class OpenSearchToolValidationError extends Error {
  readonly code = "VALIDATION_ERROR" as const;
  readonly issues: readonly ToolValidationIssue[];
  readonly retryable = true as const;
  readonly retryHint: string;
  readonly toolName: string;

  constructor(
    toolName: string,
    issues: readonly ToolValidationIssue[],
    retryHint: string
  ) {
    const summary = issues
      .map((issue) =>
        issue.path === "$" ? issue.message : `${issue.path}: ${issue.message}`
      )
      .join("; ");
    super(`Invalid arguments for ${toolName}: ${summary}. ${retryHint}`);
    this.name = "OpenSearchToolValidationError";
    this.toolName = toolName;
    this.issues = issues;
    this.retryHint = retryHint;
  }
}

export interface OpenSearchCodeSearchOptions {
  readonly language?: string;
  readonly numResults?: number;
  readonly path?: string;
  readonly repo?: string;
  readonly sources?: readonly CodeSearchProviderName[];
  readonly useRegexp?: boolean;
}

export interface OpenSearchFetchOptions {
  readonly maxCharacters?: number;
}

export interface OpenSearchClientLike<
  TSearchResult extends WebSearchResult = WebSearchResult,
  TFetchResult extends WebFetchResult = WebFetchResult,
  TCodeSearchResult extends CodeSearchResult = CodeSearchResult,
> {
  codeSearch: (
    query: string,
    options?: OpenSearchCodeSearchOptions
  ) => Promise<TCodeSearchResult[]>;
  fetch: ((
    url: string,
    options?: OpenSearchFetchOptions
  ) => Promise<TFetchResult>) &
    ((
      urls: readonly string[],
      options?: OpenSearchFetchOptions
    ) => Promise<TFetchResult[]>);
  search: (query: string, maxResults?: number) => Promise<TSearchResult[]>;
}

export interface OpenSearchToolsOptions<
  TClient extends OpenSearchClientLike = OpenSearchClientLike,
  TOpenSearchOptions = unknown,
> {
  readonly client?: TClient;
  readonly openSearchOptions?: TOpenSearchOptions;
}

export type CreateOpenSearch<
  TClient extends OpenSearchClientLike = OpenSearchClientLike,
  TOpenSearchOptions = unknown,
> = (options?: TOpenSearchOptions) => TClient;

export interface OpenSearchToolRuntime<
  TClient extends OpenSearchClientLike = OpenSearchClientLike,
  TOpenSearchOptions = unknown,
> {
  readonly createOpenSearch: CreateOpenSearch<TClient, TOpenSearchOptions>;
}

export interface CodeSearchTool<
  TCodeSearchResult extends CodeSearchResult = CodeSearchResult,
> {
  readonly description: string;
  execute: (
    input: CodeSearchInput,
    options: ToolExecutionOptions<unknown>
  ) => Promise<TCodeSearchResult[]>;
  readonly inputSchema: typeof codeSearchInputSchema;
  readonly outputSchema: typeof codeSearchOutputSchema;
}

export interface WebSearchTool<
  TSearchResult extends WebSearchResult = WebSearchResult,
> {
  readonly description: string;
  execute: (
    input: WebSearchInput,
    options: ToolExecutionOptions<unknown>
  ) => Promise<TSearchResult[]>;
  readonly inputSchema: typeof webSearchInputSchema;
  readonly outputSchema: typeof webSearchOutputSchema;
}

export interface WebFetchTool<
  TFetchResult extends WebFetchResult = WebFetchResult,
> {
  readonly description: string;
  execute: (
    input: WebFetchInput,
    options: ToolExecutionOptions<unknown>
  ) => Promise<TFetchResult[]>;
  readonly inputSchema: typeof webFetchInputSchema;
  readonly outputSchema: typeof webFetchOutputSchema;
}

export interface OpenSearchToolSet<
  TSearchResult extends WebSearchResult = WebSearchResult,
  TFetchResult extends WebFetchResult = WebFetchResult,
  TCodeSearchResult extends CodeSearchResult = CodeSearchResult,
> {
  readonly code_search: CodeSearchTool<TCodeSearchResult>;
  readonly web_fetch: WebFetchTool<TFetchResult>;
  readonly web_search: WebSearchTool<TSearchResult>;
}

export const codeSearchDescription =
  "Search public source code across GitHub, grep.app, Sourcegraph, and Exa Code. " +
  "Use for implementation examples, symbol or API usage, repository paths, error strings, and regex code patterns. " +
  "Do not use for general web facts, news, or reading full webpages; use web_search to discover webpages or web_fetch to read known URLs. " +
  "Returns file-grouped matches with repository, path, URL, provider, optional metadata, and line-numbered snippets. " +
  "Searches public indexed code only (not local files); capped at numResults (1-30, default 10), GitHub requires a token, and exa-code skips repo, path, and useRegexp filters.";

export const webSearchDescription =
  "Search the public web and return ranked search results with titles, URLs, highlights, and source labels. " +
  "Use for current facts, documentation, news, people, companies, and discovering URLs. " +
  "Do not use for searching source code or repository symbols (use code_search), or for reading a URL you already know (use web_fetch). " +
  "Returns compact ranked snippets rather than full page bodies. Follow promising URLs with web_fetch when you need full markdown content. " +
  "Coverage and freshness depend on configured search engines; capped at numResults (1-15, default 5).";

export const webFetchDescription =
  "Fetch one or more public webpages and extract clean markdown with source metadata. " +
  "Use after web_search when a result needs full-page content, or directly when you already have exact HTTP/HTTPS URLs. " +
  "Do not use to search the web or discover unknown URLs (use web_search), or to search across code repositories (use code_search). " +
  "Returns per-URL title, canonical URL, character length, and extracted markdown. " +
  "Accepts 1-10 public HTTP/HTTPS URLs without credentials; text is truncated to maxCharacters (default 12000), and login-gated, paywalled, or bot-blocked pages may fail.";

export function createOpenSearchToolsForRuntime<
  TSearchResult extends WebSearchResult,
  TFetchResult extends WebFetchResult,
  TCodeSearchResult extends CodeSearchResult,
  TClient extends OpenSearchClientLike<
    TSearchResult,
    TFetchResult,
    TCodeSearchResult
  >,
  TOpenSearchOptions,
>(
  runtime: OpenSearchToolRuntime<TClient, TOpenSearchOptions>,
  options: OpenSearchToolsOptions<TClient, TOpenSearchOptions> = {}
): OpenSearchToolSet<TSearchResult, TFetchResult, TCodeSearchResult> {
  const client = resolveClient(runtime, options);
  const tools = {
    web_search: createWebSearchToolForClient(client),
    web_fetch: createWebFetchToolForClient<TFetchResult>(client),
    code_search: createCodeSearchToolForClient(client),
  } satisfies OpenSearchToolSet<TSearchResult, TFetchResult, TCodeSearchResult>;

  return tools;
}

export function createCodeSearchToolForRuntime<
  TSearchResult extends WebSearchResult,
  TFetchResult extends WebFetchResult,
  TCodeSearchResult extends CodeSearchResult,
  TClient extends OpenSearchClientLike<
    TSearchResult,
    TFetchResult,
    TCodeSearchResult
  >,
  TOpenSearchOptions,
>(
  runtime: OpenSearchToolRuntime<TClient, TOpenSearchOptions>,
  options: OpenSearchToolsOptions<TClient, TOpenSearchOptions> = {}
): CodeSearchTool<TCodeSearchResult> {
  return createCodeSearchToolForClient(resolveClient(runtime, options));
}

export function createWebSearchToolForRuntime<
  TSearchResult extends WebSearchResult,
  TFetchResult extends WebFetchResult,
  TClient extends OpenSearchClientLike<TSearchResult, TFetchResult>,
  TOpenSearchOptions,
>(
  runtime: OpenSearchToolRuntime<TClient, TOpenSearchOptions>,
  options: OpenSearchToolsOptions<TClient, TOpenSearchOptions> = {}
): WebSearchTool<TSearchResult> {
  return createWebSearchToolForClient(resolveClient(runtime, options));
}

export function createWebFetchToolForRuntime<
  TSearchResult extends WebSearchResult,
  TFetchResult extends WebFetchResult,
  TClient extends OpenSearchClientLike<TSearchResult, TFetchResult>,
  TOpenSearchOptions,
>(
  runtime: OpenSearchToolRuntime<TClient, TOpenSearchOptions>,
  options: OpenSearchToolsOptions<TClient, TOpenSearchOptions> = {}
): WebFetchTool<TFetchResult> {
  return createWebFetchToolForClient<TFetchResult>(
    resolveClient(runtime, options)
  );
}

function sanitizeUntrustedText(value: string, maxLength: number): string {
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
  const hasSourceIssue = issues.some(
    (issue) => issue.path === "sources" || issue.path.startsWith("sources.")
  );
  if (toolName === "code_search") {
    if (hasSourceIssue) {
      return `Fix sources using allowed providers (${CODE_SEARCH_PROVIDER_NAMES.join(", ")}), or omit sources to query all configured providers.`;
    }
    return "Provide a non-empty query string and valid optional filters (numResults: 1-30, repo, path, language, useRegexp, sources). Remove unknown keys and retry.";
  }

  if (toolName === "web_search") {
    return "Provide a non-empty query string and optional integer numResults between 1 and 15. Remove unknown keys and retry.";
  }

  return `Provide 1-${MAX_FETCH_URLS} public HTTP/HTTPS URLs without credentials in urls, and optional positive integer maxCharacters. Remove unknown keys and retry.`;
}

function parseToolInput<TSchema extends z.ZodType>(
  toolName: string,
  schema: TSchema,
  input: unknown
): z.infer<TSchema> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) =>
      formatValidationIssue(toolName, issue)
    );
    throw new OpenSearchToolValidationError(
      toolName,
      issues,
      buildValidationRetryHint(toolName, issues)
    );
  }
  return parsed.data;
}

function resolveClient<
  TSearchResult extends WebSearchResult,
  TFetchResult extends WebFetchResult,
  TClient extends OpenSearchClientLike<TSearchResult, TFetchResult>,
  TOpenSearchOptions,
>(
  runtime: OpenSearchToolRuntime<TClient, TOpenSearchOptions>,
  options: OpenSearchToolsOptions<TClient, TOpenSearchOptions>
): TClient {
  const { client, openSearchOptions } = options;

  if (client && openSearchOptions) {
    throw new Error("Provide either client or openSearchOptions, not both.");
  }

  return client ?? runtime.createOpenSearch(openSearchOptions);
}

function createCodeSearchToolForClient<
  TCodeSearchResult extends CodeSearchResult,
>(
  client: Pick<
    OpenSearchClientLike<WebSearchResult, WebFetchResult, TCodeSearchResult>,
    "codeSearch"
  >
): CodeSearchTool<TCodeSearchResult> {
  return {
    description: codeSearchDescription,
    execute: async (input) => {
      const validated = parseToolInput(
        "code_search",
        codeSearchInputSchema,
        input
      );
      return await client.codeSearch(
        validated.query,
        getCodeSearchOptions(validated)
      );
    },
    inputSchema: codeSearchInputSchema,
    outputSchema: codeSearchOutputSchema,
  };
}

function createWebSearchToolForClient<TSearchResult extends WebSearchResult>(
  client: Pick<OpenSearchClientLike<TSearchResult, WebFetchResult>, "search">
): WebSearchTool<TSearchResult> {
  const toolConfig: WebSearchTool<TSearchResult> = {
    description: webSearchDescription,
    execute: async (input) => {
      const validated = parseToolInput(
        "web_search",
        webSearchInputSchema,
        input
      );
      return await client.search(
        validated.query,
        getSearchResultCount(validated)
      );
    },
    inputSchema: webSearchInputSchema,
    outputSchema: webSearchOutputSchema,
  };

  return toolConfig;
}

function createWebFetchToolForClient<TFetchResult extends WebFetchResult>(
  client: Pick<OpenSearchClientLike<WebSearchResult, TFetchResult>, "fetch">
): WebFetchTool<TFetchResult> {
  const toolConfig: WebFetchTool<TFetchResult> = {
    description: webFetchDescription,
    execute: async (input) => {
      const validated = parseToolInput("web_fetch", webFetchInputSchema, input);
      return await client.fetch(validated.urls, getFetchOptions(validated));
    },
    inputSchema: webFetchInputSchema,
    outputSchema: webFetchOutputSchema,
  };

  return toolConfig;
}

export function getCodeSearchOptions(
  input: CodeSearchInput
): OpenSearchCodeSearchOptions {
  const uniqueSources = input.sources ? [...new Set(input.sources)] : undefined;

  return {
    ...(input.language ? { language: input.language } : {}),
    numResults: input.numResults ?? DEFAULT_CODE_SEARCH_RESULT_COUNT,
    ...(input.path ? { path: input.path } : {}),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(uniqueSources ? { sources: uniqueSources } : {}),
    ...(input.useRegexp === undefined ? {} : { useRegexp: input.useRegexp }),
  };
}

export function getSearchResultCount(input: WebSearchInput): number {
  return input.numResults ?? DEFAULT_SEARCH_RESULT_COUNT;
}

function getFetchOptions(
  input: WebFetchInput
): OpenSearchFetchOptions | undefined {
  if (input.maxCharacters === undefined) {
    return;
  }

  return { maxCharacters: input.maxCharacters };
}

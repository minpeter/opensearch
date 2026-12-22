import type {
  CodeSearchResult,
  FetchResult,
  OpenSearchClient,
  OpenSearchOptions,
  SearchResult,
} from "@minpeter/opensearch";
import { createOpenSearch as createEdgeOpenSearch } from "@minpeter/opensearch";
import type {
  CodeSearchTool as SharedCodeSearchTool,
  CreateOpenSearch as SharedCreateOpenSearch,
  OpenSearchToolRuntime as SharedOpenSearchToolRuntime,
  OpenSearchToolSet as SharedOpenSearchToolSet,
  OpenSearchToolsOptions as SharedOpenSearchToolsOptions,
  WebFetchTool as SharedWebFetchTool,
  WebSearchTool as SharedWebSearchTool,
} from "./tool-factory.ts";
import {
  createCodeSearchToolForRuntime,
  createOpenSearchToolsForRuntime,
  createWebFetchToolForRuntime,
  createWebSearchToolForRuntime,
} from "./tool-factory.ts";

export type {
  CodeSearchResult,
  FetchResult,
  OpenSearchClient,
  OpenSearchOptions,
  SearchResult,
} from "@minpeter/opensearch";
export type { ToolValidationIssue } from "./tool-factory.ts";
export { OpenSearchToolValidationError } from "./tool-factory.ts";
export type {
  CodeSearchInput,
  WebFetchInput,
  WebSearchInput,
} from "./tool-schemas.ts";
export {
  CODE_SEARCH_PROVIDER_NAMES,
  codeSearchInputSchema,
  codeSearchOutputSchema,
  toCanonicalInputJsonSchema,
  webFetchInputSchema,
  webFetchOutputSchema,
  webSearchInputSchema,
  webSearchOutputSchema,
} from "./tool-schemas.ts";

export type CreateOpenSearch = SharedCreateOpenSearch<
  OpenSearchClient,
  OpenSearchOptions
>;
export type OpenSearchToolRuntime = SharedOpenSearchToolRuntime<
  OpenSearchClient,
  OpenSearchOptions
>;
export type OpenSearchToolsOptions = SharedOpenSearchToolsOptions<
  OpenSearchClient,
  OpenSearchOptions
>;
export type OpenSearchToolSet = SharedOpenSearchToolSet<
  SearchResult,
  FetchResult,
  CodeSearchResult
>;
export type CodeSearchTool = SharedCodeSearchTool<CodeSearchResult>;
export type WebFetchTool = SharedWebFetchTool<FetchResult>;
export type WebSearchTool = SharedWebSearchTool<SearchResult>;

const edgeRuntime: OpenSearchToolRuntime = {
  createOpenSearch: createEdgeOpenSearch,
};

export function createOpenSearchTools(
  options: OpenSearchToolsOptions = {}
): OpenSearchToolSet {
  return createOpenSearchToolsForRuntime(edgeRuntime, options);
}

export function createCodeSearchTool(
  options: OpenSearchToolsOptions = {}
): CodeSearchTool {
  return createCodeSearchToolForRuntime(edgeRuntime, options);
}

export function createWebSearchTool(
  options: OpenSearchToolsOptions = {}
): WebSearchTool {
  return createWebSearchToolForRuntime(edgeRuntime, options);
}

export function createWebFetchTool(
  options: OpenSearchToolsOptions = {}
): WebFetchTool {
  return createWebFetchToolForRuntime(edgeRuntime, options);
}

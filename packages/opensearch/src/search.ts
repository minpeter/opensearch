import pRetry from "p-retry";

import { awaitAbortable, throwIfAborted } from "./abort.ts";
import type { CacheOptions } from "./cache.ts";
import { resolveCacheOptions, TtlCache } from "./cache.ts";
import type { EnvironmentReader } from "./environment.ts";
import { processEnvironmentReader } from "./environment.ts";
import type { OpenSearchObserver } from "./observability.ts";
import {
  createOpenSearchObserver,
  emitCacheEvent,
  emitFallbackEvent,
  observeOperation,
  observeProviderAttempt,
} from "./observability.ts";
import {
  formatFailureSummary,
  SearchEngineError,
  SearchExecutionError,
} from "./search/errors.ts";
import { getSearchProviders } from "./search/providers.ts";
import type { SearchProvider, SearchResult } from "./search/types.ts";
import {
  SEARCH_ENGINE_NAMES as SEARCH_ENGINE_NAMES_VALUE,
  searchResultSchema as searchResultSchemaValue,
  searchResultsSchema as searchResultsSchemaValue,
} from "./search/types.ts";

export const SEARCH_ENGINE_NAMES = SEARCH_ENGINE_NAMES_VALUE;
export const searchResultSchema = searchResultSchemaValue;
export const searchResultsSchema = searchResultsSchemaValue;

const SEARCH_CACHE_TTL_MS = 3 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 256;

export interface SearchCallOptions {
  /** Skip the response cache for this call. Retry behavior is unchanged. */
  readonly cache?: "bypass";
  readonly signal?: AbortSignal;
}

export interface SearchService {
  search: (query: string, numResults?: number) => Promise<SearchResult[]>;
  searchStream: (
    query: string,
    numResults?: number
  ) => AsyncGenerator<SearchResult[], void, undefined>;
  searchWithRetryAndCache: (
    query: string,
    maxResults?: number,
    options?: SearchCallOptions
  ) => Promise<SearchResult[]>;
}

export interface CreateSearchServiceOptions {
  readonly cache?: CacheOptions;
  readonly observer?: OpenSearchObserver;
  readonly providers?: (env: EnvironmentReader) => SearchProvider[];
}

const defaultSearchService = createSearchService(processEnvironmentReader);

export function createSearchService(
  env: EnvironmentReader = processEnvironmentReader,
  options: CreateSearchServiceOptions = {}
): SearchService {
  const resolveProviders = options.providers ?? getSearchProviders;
  const observer = options.observer ?? createOpenSearchObserver();
  const cacheOptions = resolveCacheOptions(options.cache, {
    maxEntries: SEARCH_CACHE_MAX_ENTRIES,
    ttlMs: SEARCH_CACHE_TTL_MS,
  });
  const searchCache = cacheOptions.enabled
    ? new TtlCache<string, SearchResult[]>(cacheOptions.ttlMs, {
        maxEntries: cacheOptions.maxEntries,
      })
    : null;
  const configuredProviders =
    env === processEnvironmentReader ? null : resolveProviders(env);

  async function runProviders(
    query: string,
    numResults: number,
    operationId: string,
    signal?: AbortSignal
  ): Promise<SearchResult[]> {
    const failures: SearchEngineError[] = [];

    const providers = configuredProviders ?? resolveProviders(env);

    for (const [index, provider] of providers.entries()) {
      throwIfAborted(signal);
      try {
        // biome-ignore lint/performance/noAwaitInLoops: providers are tried sequentially according to fallback priority
        const results = await observeProviderAttempt(
          observer,
          {
            operation: "search",
            operationId,
            provider: provider.name,
          },
          () => provider.search(query, numResults, signal)
        );
        return results.slice(0, numResults);
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof SearchEngineError) {
          if (error.status === 451) {
            throw error;
          }
          failures.push(error);
          const nextProvider = providers[index + 1];
          if (nextProvider) {
            emitFallbackEvent(observer, {
              fromProvider: provider.name,
              operation: "search",
              operationId,
              reason: error.kind,
              toProvider: nextProvider.name,
            });
          }
          continue;
        }

        throw error;
      }
    }

    throw createSearchExecutionError(failures);
  }

  function searchOnce(query: string, numResults = 10): Promise<SearchResult[]> {
    return observeOperation(
      observer,
      { inputCount: 1, operation: "search" },
      (operationId) => {
        emitCacheEvent(observer, "search", operationId, "bypass");
        return runProviders(query, numResults, operationId);
      }
    );
  }

  function searchWithCache(
    query: string,
    maxResults = 10,
    callOptions: SearchCallOptions = {}
  ): Promise<SearchResult[]> {
    if (callOptions.signal?.aborted) {
      return Promise.reject(
        callOptions.signal.reason === undefined
          ? new DOMException("The operation was aborted", "AbortError")
          : callOptions.signal.reason
      );
    }
    const operation = observeOperation(
      observer,
      { inputCount: 1, operation: "search" },
      async (operationId) => {
        const cacheKey = createSearchCacheKey(query, maxResults);
        const execute = async (signal?: AbortSignal) =>
          pRetry(
            async () => runProviders(query, maxResults, operationId, signal),
            {
              factor: 2,
              minTimeout: 2000,
              retries: 2,
              shouldRetry: ({ error }) => {
                throwIfAborted(signal);
                return shouldRetrySearchError(error);
              },
              signal,
            }
          );
        if (searchCache === null || callOptions.cache === "bypass") {
          emitCacheEvent(observer, "search", operationId, "bypass");
          return (await execute(callOptions.signal)).slice(0, maxResults);
        }

        emitCacheEvent(
          observer,
          "search",
          operationId,
          searchCache.has(cacheKey) ? "hit" : "miss"
        );
        const waiter = searchCache.createWaiter(callOptions.signal);
        try {
          const results = await waiter.waitFor(
            searchCache.getOrSet(cacheKey, execute, waiter)
          );
          return results.slice(0, maxResults);
        } finally {
          searchCache.releaseWaiter(waiter);
        }
      }
    );
    return searchCache === null || callOptions.cache === "bypass"
      ? awaitAbortable(operation, callOptions.signal)
      : operation;
  }

  async function* searchStreamImpl(
    query: string,
    numResults = 10
  ): AsyncGenerator<SearchResult[], void, undefined> {
    const providers = configuredProviders ?? resolveProviders(env);
    const operationId = observer.createOperationId("search");
    const startedAt = observer.now();
    const failures: SearchEngineError[] = [];
    observer.emit({
      inputCount: 1,
      operation: "search",
      operationId,
      phase: "start",
      timestampMs: startedAt,
      type: "operation",
    });

    try {
      let delivered = 0;
      const queue = providers.map((provider) => ({
        attempt: attemptStreamProvider(
          provider,
          query,
          numResults,
          operationId,
          failures
        ),
        provider,
      }));
      while (queue.length > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: results are yielded in completion order, so each provider's settlement is awaited one at a time
        const settled = await Promise.race(queue.map((entry) => entry.attempt));
        queue.splice(
          queue.findIndex((entry) => entry.provider === settled.provider),
          1
        );
        if (settled.results !== null && settled.results.length > 0) {
          delivered += 1;
          yield settled.results;
        }
      }

      if (delivered === 0) {
        throw createSearchExecutionError(failures);
      }
      observer.emit({
        durationMs: observer.now() - startedAt,
        inputCount: 1,
        operation: "search",
        operationId,
        phase: "success",
        resultCount: delivered,
        timestampMs: observer.now(),
        type: "operation",
      });
    } catch (error) {
      observer.emit({
        durationMs: observer.now() - startedAt,
        error:
          error instanceof Error
            ? { name: error.name }
            : { name: "UnknownError" },
        inputCount: 1,
        operation: "search",
        operationId,
        phase: "failure",
        timestampMs: observer.now(),
        type: "operation",
      });
      throw error;
    }
  }

  async function attemptStreamProvider(
    provider: SearchProvider,
    query: string,
    numResults: number,
    operationId: string,
    failures: SearchEngineError[]
  ): Promise<{ provider: SearchProvider; results: SearchResult[] | null }> {
    const results = await observeProviderAttempt(
      observer,
      { operation: "search", operationId, provider: provider.name },
      async () => {
        try {
          const found = await provider.search(query, numResults);
          return found.slice(0, numResults);
        } catch (error) {
          if (error instanceof SearchEngineError) {
            if (error.status === 451) {
              throw error;
            }
            failures.push(error);
          } else {
            failures.push(
              new SearchEngineError(
                provider.name,
                "transient",
                `${provider.name} search failed: ${
                  error instanceof Error ? error.message : String(error)
                }`
              )
            );
          }
          return null;
        }
      }
    );
    return { provider, results };
  }

  return {
    search: searchOnce,
    searchStream: searchStreamImpl,
    searchWithRetryAndCache: searchWithCache,
  };
}

export function search(
  query: string,
  numResults = 10,
  options?: SearchCallOptions
): Promise<SearchResult[]> {
  return defaultSearchService.searchWithRetryAndCache(
    query,
    numResults,
    options
  );
}

export function searchWithRetryAndCache(
  query: string,
  maxResults = 10,
  options?: SearchCallOptions
): Promise<SearchResult[]> {
  return defaultSearchService.searchWithRetryAndCache(
    query,
    maxResults,
    options
  );
}

export function searchStream(
  query: string,
  numResults = 10
): AsyncGenerator<SearchResult[], void, undefined> {
  return defaultSearchService.searchStream(query, numResults);
}

function shouldRetrySearchError(error: Error): boolean {
  if (error instanceof SearchEngineError && error.status === 451) {
    return false;
  }
  if (error instanceof SearchExecutionError) {
    return error.retryable;
  }

  return true;
}

function createSearchCacheKey(query: string, maxResults: number): string {
  return `${query}\u0000${maxResults}`;
}

function createSearchExecutionError(
  failures: SearchEngineError[]
): SearchExecutionError {
  if (failures.every((failure) => failure.kind === "no-results")) {
    return new SearchExecutionError("No Results", false);
  }

  const failedEngines = failures.map((failure) => failure.engine).join(", ");
  const failureSummary = formatFailureSummary(failures);

  if (failures.every((failure) => failure.kind === "blocked")) {
    return new SearchExecutionError(
      `All search engines failed: ${failedEngines}${failureSummary}`,
      false
    );
  }

  if (failures.every((failure) => failure.kind !== "no-results")) {
    return new SearchExecutionError(
      `Search failed across all engines: ${failedEngines}${failureSummary}`,
      failures.every((failure) => failure.kind === "transient")
    );
  }

  return new SearchExecutionError(
    `All search engines failed: ${failedEngines}${failureSummary}`,
    false
  );
}

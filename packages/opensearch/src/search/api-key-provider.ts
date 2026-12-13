import type { ApiKeyPool } from "../credentials/api-key-pool.ts";
import type {
  CredentialPair,
  CredentialPairPool,
} from "../credentials/credential-pairs.ts";
import type { JsonProviderRequest } from "./api-provider-utils.ts";
import { createJsonSearchProvider } from "./api-provider-utils.ts";
import { SearchEngineError } from "./errors.ts";
import type {
  ParsedResult,
  SearchEngineName,
  SearchProvider,
  SearchResult,
} from "./types.ts";

interface PooledSearchProviderSpec {
  readonly apiKeyPool: ApiKeyPool;
  readonly name: SearchEngineName;
  searchWithApiKey: (
    apiKey: string,
    query: string,
    numResults: number,
    signal?: AbortSignal
  ) => Promise<SearchResult[]>;
}

interface PooledJsonProviderSpec {
  readonly apiKeyPool: ApiKeyPool;
  buildRequest: (
    apiKey: string,
    query: string,
    numResults: number
  ) => JsonProviderRequest;
  readonly name: SearchEngineName;
  parse: (payload: unknown) => ParsedResult[];
}

interface PooledCredentialPairProviderSpec {
  readonly credentialPairPool: CredentialPairPool;
  readonly name: SearchEngineName;
  searchWithCredentials: (
    credentials: CredentialPair,
    query: string,
    numResults: number,
    signal?: AbortSignal
  ) => Promise<SearchResult[]>;
}

export function createPooledSearchProvider(
  spec: PooledSearchProviderSpec
): SearchProvider | null {
  if (!spec.apiKeyPool.hasApiKeys()) {
    return null;
  }

  return {
    name: spec.name,
    async search(query: string, numResults: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const attemptOrder = spec.apiKeyPool.getAttemptOrder();
      let lastRateLimitError: SearchEngineError | null = null;

      for (const apiKey of attemptOrder) {
        try {
          // biome-ignore lint/performance/noAwaitInLoops: API keys are retried sequentially after retryable failures
          return await spec.searchWithApiKey(apiKey, query, numResults, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (isKeyPoolRetryableError(error)) {
            lastRateLimitError = error;
            continue;
          }

          throw error;
        }
      }

      if (lastRateLimitError) {
        throw lastRateLimitError;
      }

      throw new SearchEngineError(
        spec.name,
        "misconfigured",
        `${spec.name} API key is not configured`
      );
    },
  };
}

export function createPooledCredentialPairSearchProvider(
  spec: PooledCredentialPairProviderSpec
): SearchProvider | null {
  if (!spec.credentialPairPool.hasCredentials()) {
    return null;
  }

  return {
    name: spec.name,
    async search(query: string, numResults: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const attemptOrder = spec.credentialPairPool.getAttemptOrder();
      let lastRateLimitError: SearchEngineError | null = null;

      for (const credentials of attemptOrder) {
        try {
          // biome-ignore lint/performance/noAwaitInLoops: credential pairs are retried sequentially after retryable failures
          return await spec.searchWithCredentials(
            credentials,
            query,
            numResults,
            signal
          );
        } catch (error) {
          signal?.throwIfAborted();
          if (isKeyPoolRetryableError(error)) {
            lastRateLimitError = error;
            continue;
          }

          throw error;
        }
      }

      if (lastRateLimitError) {
        throw lastRateLimitError;
      }

      throw new SearchEngineError(
        spec.name,
        "misconfigured",
        `${spec.name} credentials are not configured`
      );
    },
  };
}

export function createPooledJsonSearchProvider(
  spec: PooledJsonProviderSpec
): SearchProvider | null {
  return createPooledSearchProvider({
    apiKeyPool: spec.apiKeyPool,
    name: spec.name,
    searchWithApiKey(apiKey, query, numResults, signal) {
      return createJsonSearchProvider({
        buildRequest: (requestQuery, requestNumResults) =>
          spec.buildRequest(apiKey, requestQuery, requestNumResults),
        name: spec.name,
        parse: spec.parse,
      }).search(query, numResults, signal);
    },
  });
}

export function compactProviders(
  providers: readonly (SearchProvider | null)[]
): SearchProvider[] {
  return providers.filter(
    (provider): provider is SearchProvider => provider !== null
  );
}

function isKeyPoolRetryableError(error: unknown): error is SearchEngineError {
  return error instanceof SearchEngineError && error.status === 429;
}

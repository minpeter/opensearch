import type { EnvironmentReader } from "../environment.ts";
import {
  fetchFirecrawlUrl,
  isFirecrawlEnabled,
} from "../providers/firecrawl/client.ts";
import { getHttpStatus } from "../providers/shared/error.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import { DEFAULT_MAX_CHARACTERS } from "./config.ts";
import type { FetchResult } from "./result.ts";
import { createFetchResult } from "./result.ts";

type FetchFallback = (url: string) => Promise<FetchResult>;
type FetchFallbackObserver = (url: string, error: Error) => void;

export async function fetchUrlViaFirecrawl(
  url: string,
  env: EnvironmentReader,
  signal?: AbortSignal
): Promise<FetchResult> {
  const result = await fetchFirecrawlUrl(
    url,
    DEFAULT_MAX_CHARACTERS,
    env,
    signal
  );
  return createFetchResult(url, result.content, result.title);
}

export function fetchUrlsViaFirecrawl(
  urls: string[],
  maxCharacters: number,
  env: EnvironmentReader,
  fallback: FetchFallback | undefined,
  maxConcurrency: number,
  signal?: AbortSignal,
  onFallback?: FetchFallbackObserver
): Promise<FetchResult[]> {
  return mapWithConcurrency(
    urls,
    maxConcurrency,
    async (url) => {
      try {
        const result = await fetchFirecrawlUrl(url, maxCharacters, env, signal);
        return createFetchResult(url, result.content, result.title);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof Error) || getHttpStatus(error) === 451) {
          throw error;
        }
        if (fallback) {
          onFallback?.(url, error);
          return fallback(url);
        }
        throw error;
      }
    },
    signal
  );
}

export async function tryFetchUrlViaFirecrawl(
  url: string,
  env: EnvironmentReader
): Promise<FetchResult | null> {
  if (!isFirecrawlEnabled(env)) {
    return null;
  }

  try {
    return await fetchUrlViaFirecrawl(url, env);
  } catch (error) {
    if (!(error instanceof Error) || getHttpStatus(error) === 451) {
      throw error;
    }
    return null;
  }
}

export async function tryFetchUrlsViaFirecrawl(
  urls: string[],
  maxCharacters: number,
  env: EnvironmentReader,
  fallback: FetchFallback | undefined,
  maxConcurrency: number
): Promise<FetchResult[] | null> {
  if (!isFirecrawlEnabled(env)) {
    return null;
  }

  try {
    return await fetchUrlsViaFirecrawl(
      urls,
      maxCharacters,
      env,
      fallback,
      maxConcurrency
    );
  } catch (error) {
    if (!(error instanceof Error) || getHttpStatus(error) === 451) {
      throw error;
    }
    return null;
  }
}

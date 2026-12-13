import { describe, expect, it, vi } from "vitest";
import {
  assertSafeHttpUrl,
  NetworkPolicyError,
} from "../node/network-policy.ts";
import type { WreqLoader } from "../node/tls-executor.ts";
import {
  fetchViaTlsImpersonation,
  tlsImpersonationEnabled,
} from "../node/tls-executor.ts";

function streamOf(content: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(content));
      controller.close();
    },
  });
}

function loaderWithFetch(
  fetchImpl: Awaited<ReturnType<WreqLoader>>["fetch"],
  profiles: readonly string[] = ["chrome_131", "chrome_142"]
): WreqLoader {
  return async () => ({
    fetch: fetchImpl,
    getProfiles: () => profiles,
  });
}

describe("tlsImpersonationEnabled", () => {
  it("requires an explicit env opt-in", () => {
    expect(tlsImpersonationEnabled({})).toBe(false);
    expect(
      tlsImpersonationEnabled({ OPENSEARCH_ENABLE_TLS_IMPERSONATION: "true" })
    ).toBe(true);
  });
});

describe("fetchViaTlsImpersonation", () => {
  it("returns an unavailable trace when disabled", async () => {
    const result = await fetchViaTlsImpersonation("https://example.com");

    expect(result.response).toBeUndefined();
    expect(result.trace[0]).toMatchObject({
      name: "tls:wreq-js:unavailable",
      verdict: "unknown",
    });
  });

  it("returns an unavailable trace when the adapter cannot load", async () => {
    const result = await fetchViaTlsImpersonation("https://example.com", {
      enabled: true,
      loader: () => Promise.reject(new Error("missing optional dependency")),
    });

    expect(result.summary).toBe("missing optional dependency");
    expect(result.trace[0]?.summary).toBe("missing optional dependency");
  });

  it("maps browser profile, referer, timeout, and trace on success", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      headers: new Headers({ "content-type": "text/html" }),
      status: 200,
      text: async () => "<article>Loaded content</article>",
    });

    const result = await fetchViaTlsImpersonation("https://example.com/a", {
      enabled: true,
      loader: loaderWithFetch(fetchImpl),
      referer: "https://example.com/",
      timeoutMs: 1234,
    });

    expect(result.response?.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.com/a",
      expect.objectContaining({
        browser: "chrome_131",
        headers: expect.objectContaining({
          Referer: "https://example.com/",
        }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(result.trace[0]).toMatchObject({
      executor: "wreq-js",
      name: "tls:wreq-js:chrome_131",
      profileUsed: "tls:chrome_131",
      verdict: "weak_ok",
    });
  });

  it("tries the next profile after a challenge", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        body: streamOf("<html>Just a moment...</html>"),
        headers: new Headers({ server: "cloudflare" }),
        status: 200,
        text: async () => "<html>Just a moment...</html>",
      })
      .mockResolvedValueOnce({
        body: streamOf("<main>Recovered content</main>"),
        headers: new Headers({ "content-type": "text/html" }),
        status: 200,
        text: async () => "<main>Recovered content</main>",
      });

    const result = await fetchViaTlsImpersonation("https://example.com/a", {
      enabled: true,
      loader: loaderWithFetch(fetchImpl, ["chrome_131", "chrome_142"]),
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.response?.status).toBe(200);
    expect(result.trace.map((attempt) => attempt.profileUsed)).toEqual([
      "tls:chrome_131",
      "tls:chrome_142",
    ]);
  });

  it("does not try the next profile after caller abort", async () => {
    const controller = new AbortController();
    const reason = new DOMException("caller stopped", "AbortError");
    const requestStarted = Promise.withResolvers<void>();
    const fetchImpl = vi.fn(() => {
      requestStarted.resolve();
      return Promise.resolve(
        new Response(new ReadableStream<Uint8Array>({ start: () => undefined }))
      );
    });

    const fetching = fetchViaTlsImpersonation("https://example.com/a", {
      enabled: true,
      loader: loaderWithFetch(fetchImpl, ["chrome_131", "chrome_142"]),
      signal: controller.signal,
    });
    await requestStarted.promise;
    controller.abort(reason);

    await expect(fetching).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("validates manual redirects before following them", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      body: null,
      headers: new Headers({ Location: "http://169.254.169.254/latest" }),
      status: 302,
      text: async () => "",
    });

    await expect(
      fetchViaTlsImpersonation("https://example.com/a", {
        abortOnError: (error) => error instanceof NetworkPolicyError,
        enabled: true,
        loader: loaderWithFetch(fetchImpl, ["chrome_131"]),
        validateUrl: (url) => {
          assertSafeHttpUrl(url);
        },
      })
    ).rejects.toBeInstanceOf(NetworkPolicyError);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.com/a",
      expect.objectContaining({ redirect: "manual" })
    );
  });

  it("rejects streamed TLS fallback bodies over the byte limit", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("x".repeat(65)));

    await expect(
      fetchViaTlsImpersonation("https://example.com/a", {
        enabled: true,
        loader: loaderWithFetch(fetchImpl, ["chrome_131"]),
        maxResponseBytes: 64,
      })
    ).rejects.toThrow("64-byte download limit");
  });
});

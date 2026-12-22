import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import { describe, expect, test, vi } from "vitest";
import type { z } from "zod";

import {
  codeSearchInputSchema,
  createOpenSearchTools,
  webFetchInputSchema,
  webSearchInputSchema,
} from "../index.ts";

const LIVE_ENABLED = process.env.RUN_LIVE_LEASELINE === "1";
const TRAILING_SLASH_PATTERN = /\/+$/u;
const LIVE_MODELS = [
  "deepseek-v4.1-flash-1017",
  "grok-4.7",
  "solar-pro-4",
  "solar-mini-4.5",
] as const;

const VALIDATORS: Readonly<Record<string, z.ZodType>> = {
  code_search: codeSearchInputSchema,
  web_fetch: webFetchInputSchema,
  web_search: webSearchInputSchema,
};

interface LeaselineConfig {
  readonly apiKey: string;
  readonly baseURL: string;
}

interface ChatCompletionToolCall {
  readonly function: {
    readonly arguments: string;
    readonly name: string;
  };
  readonly id: string;
  readonly type: "function";
}

interface ChatCompletionResponse {
  readonly choices?: readonly {
    readonly message?: {
      readonly content?: string | null;
      readonly tool_calls?: readonly ChatCompletionToolCall[];
    };
  }[];
  readonly error?: { readonly message?: string };
}

function loadLeaselineConfig(): LeaselineConfig {
  const configPath = join(homedir(), ".config/opencode/opencode.json");
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
    readonly providers?: {
      readonly leaseline?: {
        readonly settings?: {
          readonly apiKey?: string;
          readonly baseURL?: string;
        };
      };
    };
  };
  const settings = parsed.providers?.leaseline?.settings;
  const apiKey = settings?.apiKey ?? process.env.LEASELINE_API_KEY;
  const baseURL = settings?.baseURL ?? process.env.LEASELINE_BASE_URL;
  if (!(apiKey && baseURL)) {
    throw new Error(
      "Missing Leaseline apiKey/baseURL in ~/.config/opencode/opencode.json or LEASELINE_API_KEY/LEASELINE_BASE_URL"
    );
  }
  return { apiKey, baseURL };
}

function buildOpenAiToolsFromAiSdk() {
  const tools = createOpenSearchTools({
    client: {
      codeSearch: vi.fn().mockResolvedValue([]),
      fetch: vi.fn().mockResolvedValue([]),
      search: vi.fn().mockResolvedValue([]),
      searchStream: vi.fn(),
    },
  });

  return Promise.all(
    Object.entries(tools).map(async ([name, tool]) => ({
      function: {
        description: tool.description,
        name,
        parameters: await asSchema(tool.inputSchema).jsonSchema,
      },
      type: "function" as const,
    }))
  );
}

async function callLeaseline(
  config: LeaselineConfig,
  model: string,
  tools: Awaited<ReturnType<typeof buildOpenAiToolsFromAiSdk>>,
  prompt: string
): Promise<{
  readonly content: string;
  readonly status: number;
  readonly toolCalls: readonly ChatCompletionToolCall[];
}> {
  const response = await fetch(
    `${config.baseURL.replace(TRAILING_SLASH_PATTERN, "")}/chat/completions`,
    {
      body: JSON.stringify({
        max_tokens: 512,
        messages: [
          {
            content:
              "You are a concise assistant. Use the provided tools only when external web search, public code search, or webpage reading is needed.",
            role: "system",
          },
          { content: prompt, role: "user" },
        ],
        model,
        temperature: 0,
        tool_choice: "auto",
        tools,
      }),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }
  );

  const body = (await response.json()) as ChatCompletionResponse;
  if (!response.ok) {
    throw new Error(
      `Leaseline API error (${response.status}) for ${model}: ${body.error?.message ?? "unknown error"}`
    );
  }

  const message = body.choices?.[0]?.message;
  return {
    content: message?.content ?? "",
    status: response.status,
    toolCalls: message?.tool_calls ?? [],
  };
}

describe.runIf(LIVE_ENABLED)(
  "Live Leaseline AI SDK schema verification",
  () => {
    const config = LIVE_ENABLED ? loadLeaselineConfig() : undefined;

    for (const model of LIVE_MODELS) {
      test(`accepts AI SDK catalog and routes accurately on ${model}`, async () => {
        if (!config) {
          throw new Error("Leaseline config not loaded");
        }
        const tools = await buildOpenAiToolsFromAiSdk();

        const [webSearchRes, codeSearchRes, webFetchRes, negativeRes] =
          await Promise.all([
            callLeaseline(
              config,
              model,
              tools,
              "What are the major features released in Node.js 22? Search the web for the top 3 results."
            ),
            callLeaseline(
              config,
              model,
              tools,
              "Find TypeScript implementations of createOpenSearch in the minpeter/opensearch repository using grep or github."
            ),
            callLeaseline(
              config,
              model,
              tools,
              "Read and extract markdown from these exact URLs: https://example.com/docs and https://example.com/changelog with a 4000 character limit per page."
            ),
            callLeaseline(
              config,
              model,
              tools,
              "Compute 17 * 23 directly and reply with only the integer. Do not call any tools."
            ),
          ]);

        expect(webSearchRes.status).toBe(200);
        expect(codeSearchRes.status).toBe(200);
        expect(webFetchRes.status).toBe(200);
        expect(negativeRes.status).toBe(200);

        const positiveCases = [
          { expectedTool: "web_search", result: webSearchRes },
          { expectedTool: "code_search", result: codeSearchRes },
          { expectedTool: "web_fetch", result: webFetchRes },
        ] as const;

        for (const testCase of positiveCases) {
          const [call] = testCase.result.toolCalls;
          expect(
            call?.function.name,
            `${model} expected ${testCase.expectedTool}`
          ).toBe(testCase.expectedTool);
          const rawArgs: unknown = JSON.parse(call?.function.arguments ?? "{}");
          const validator = VALIDATORS[testCase.expectedTool];
          expect(
            validator?.safeParse(rawArgs).success,
            `${model} ${testCase.expectedTool} args failed validation: ${call?.function.arguments}`
          ).toBe(true);
        }

        expect(negativeRes.toolCalls).toHaveLength(0);
        expect(negativeRes.content).toContain("391");
      }, 90_000);
    }
  }
);

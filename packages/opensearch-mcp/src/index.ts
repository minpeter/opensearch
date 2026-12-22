import { createOpenSearch } from "@minpeter/opensearch/node";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import pkg from "../package.json" with { type: "json" };
import { resolveGitHubToken } from "./github-token.ts";
import { createMcpEventSink } from "./observability.ts";
import { createOpenSearchMcpServer } from "./server.ts";

const eventSink = createMcpEventSink();
const githubToken = await resolveGitHubToken();
const client = createOpenSearch({
  ...(githubToken ? { codeSearch: { githubToken } } : {}),
  ...(eventSink ? { observability: { onEvent: eventSink } } : {}),
});

const server = createOpenSearchMcpServer({
  client,
  version: pkg.version,
});

const transport = new StdioServerTransport();
await server.connect(transport);

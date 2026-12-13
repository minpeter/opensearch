---
packages:
  npm:@minpeter/opensearch:
    type: patch
  npm:opensearch-mcp:
    type: patch
  npm:opensearch-ai-sdk:
    type: patch
---

## Security hardening and dependency updates

- Harden URL/HTML sanitization and enforce strict URL hostname/origin checks (#99, #101).
- Patch transitive security overrides and update runtime dependencies across packages (`@modelcontextprotocol/sdk`, `@cfworker/json-schema`, `jsdom`, `p-retry`, `turndown`, `undici`, `unpdf`, `wreq-js`, `zod`) (#82, #98, #100, #104, #106, #107, #108).
- Upgrade Biome/Ultracite tooling and apply Biome 2.6 lint/format updates (#97, #109).

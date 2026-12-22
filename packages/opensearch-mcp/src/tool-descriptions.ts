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

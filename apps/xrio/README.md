[![Xrio. Give your agent the web.](https://raw.githubusercontent.com/xrio-ai/xrio/main/.github/assets/banner.svg)](https://xrio.com)

**Xrio gets the real page where other tools get blocked.** Give your AI agent fast web search and clean Markdown from pages that load with JavaScript. Xrio runs on your machine with Xrio Browser, its own build of Chromium.

> **2x the real pages of the best AI model's fetch**
>
> In our December 2026 test, Xrio returned the real page on 95.5% of attempts, against Gemini at 47.4%, Claude at 41.0% and ChatGPT at 14.7%. [How we measured](https://github.com/xrio-ai/xrio/blob/main/.github/MEASUREMENTS.md)
>
> **Search** returns titles, links and snippets without loading every page.

## Try it

Give your agent this prompt.

```text
Set up Xrio for yourself: read https://xrio.com/agents.md and follow it.
```

To install with npm on Linux x64 or macOS with Apple silicon, check the [Node and system requirements](https://xrio.com/docs/install#requirements) first.

```sh
npm install -g xrio-ai
xrio browser install
xrio fetch https://example.com/
```

The last command prints the page's main content as Markdown.

## Search and read

Search for a topic, then fetch a page from the results.

```sh
xrio search "Python pathlib documentation"
xrio fetch https://docs.python.org/3/library/pathlib.html
```

Use [the CLI](https://xrio.com/docs/cli) to map a site, fetch a list of URLs with Batch or follow links with Crawl. To give your agent those tools, [connect the MCP server](https://xrio.com/docs/mcp#add-it-to-a-client) with the command `xrio` and the argument `mcp`.

[TypeScript SDK](https://xrio.com/docs/typescript-sdk) · [Python SDK](https://xrio.com/docs/python-sdk) · [REST API](https://xrio.com/docs/rest-api) · [Network requests and updates](https://github.com/xrio-ai/xrio/blob/main/.github/NETWORK.md) · [GitHub](https://github.com/xrio-ai/xrio)

## License

[AGPL-3.0-only](https://github.com/xrio-ai/xrio/blob/main/apps/xrio/LICENSE). The Xrio name and logo are not covered by this license. See [NOTICE](https://github.com/xrio-ai/xrio/blob/main/apps/xrio/NOTICE) for third-party credits.

Xrio finds where an IP address is with [IP Geolocation by DB-IP](https://db-ip.com), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

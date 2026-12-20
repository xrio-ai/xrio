---
"xrio-contract": patch
"xrio-ai": patch
---

The input schemas of the MCP server's `search`, `map` and `crawl` tools no longer name half of a character, a lone UTF-16 surrogate, in a pattern. OpenAI's Responses API refused the `map` and `crawl` tools for such a pattern, and with either of them the whole request, so an agent built on that API, through a client that passes the schemas on as served, could use none of the server's tools. The JSON Schemas of a Search's `query` and of a Map's or a Crawl's `include` and `exclude` rules, which the REST API's OpenAPI document gives too, now leave that one check to the Engine, which still refuses a query or a rule with half of a character, with the same message as before.

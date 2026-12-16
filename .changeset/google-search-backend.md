---
"xrio-ai": patch
"xrio-contract": patch
"xrio-sdk": patch
---

`google` is now a Search Backend, beside `bing` and `duckduckgo`. A Search uses it only when it is named: by `xrio search --backend google`, by the setting `--search-backend google` (`XRIO_SEARCH_BACKEND`, `search.backend` in `xrio.yaml`), or by `backend` in a REST, MCP or SDK request. A Search that names no backend searches as before. A Search on `google` takes `--limit`, `--country`, `--language` and `--timeout` as on the other backends, reading the results each of Google's pages shows, at most ten. It gives an answer box for a currency's conversion, the weather, a calculation, an answer of a few words, and a passage of a page Google shows above its results.

Google's results pages give nearly every result's link as a redirect of Google's that holds no destination. A Search on `google` gives such a redirect as the result's `url`, marked with `"redirect": true`, and the same holds for sitelinks. It follows no link itself, since that would ask Google once more for each result. A Fetch of such a URL follows the redirect to the page. The redirect may stop leading to its page after a while, and Google may answer several such Fetches in a row from one address with a page that checks its visitor. `xrio search` and the MCP tool write `(redirect)` after such a URL. A result's `url` from `bing` or `duckduckgo` is the page itself, as before, and carries no `redirect`.

Where Google lays its question about cookies over the results page, the results beneath it are read. Where it sends the browser to its own page that asks instead, the Search ends as an unreadable results page, naming that page. A page Google refuses, such as its page for unusual traffic, ends the Search as `blocked`, as on any other backend. Through a residential proxy, Google is likely to refuse a Search so.

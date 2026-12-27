---
"xrio-ai": minor
"xrio-contract": minor
"xrio-sdk": minor
---

A Search's answer now says when its results are for a corrected spelling of the query: `data.correctedQuery` names the spelling the search engine's first results page said it shows results for, as it does for a typing slip. The results then begin with that page's, and any later page's follow; when the Search set that page aside for holding fewer results than it wants, they begin with those of the page a browser built in its place, which were judged against that spelling. It is absent when the results are for the query as asked, and when a page names a different query rather than a spelling of it. `xrio search` writes it under the line that counts the results, as `Results for the corrected spelling: <text>`, and the MCP search tool's answer gives it under its own heading.

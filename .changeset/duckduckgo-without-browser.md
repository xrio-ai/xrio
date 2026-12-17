---
"xrio-ai": minor
---

Search answers sooner without a proxy on the `duckduckgo` backend, whether a Search names it or reaches it after another backend refused it or could not read its page. Its first results page is now read without a browser, from the page DuckDuckGo serves without scripts, by the same client of the Engine's own that reads `bing`'s first page, with the same user agent, request headers and per-site interval. On a Linux server, warm and without a proxy, over 19 varied queries asked one at a time 3 s apart, the 17 Searches answered this way took a median of 751 ms, as `xrio search` measures it from start to exit, and carried about 6 KB of the page where a browser's page carried about 2 MB.

The page's region comes from the Search's own language, as on the browser's page, or else from the exit's IP address, so it doesn't wait for a session to show the exit's language and country, and it is read this way on macOS and Windows too. It reads a Search with no country, no language or an English one, wanting at most 10 results, with a timeout of 10 s or more, whose query uses no search syntax and isn't one the classifier recognizes as asking for a currency's conversion, the one answer box this backend reads.

On such a Search, no result has a site name, a date or sitelinks; a result's snippet may quote another passage of its page than the page a browser gets quotes; and the related searches are empty. A page the site refuses, that cannot be read, that says the search found nothing, that answers another query, whose results are off topic, or that holds fewer results than the Search wants, is read in a browser within the same Search. For a first results page read this way, `meta` reads as it does for `bing`'s: the client's connection as its session, `windows` as its `os`, `mode: "http"`, one attempt, and no browser time in `meta.cost`.

After a page read without a browser that is no results page, as a check the site asks a client to pass, that backend's first pages are read in a browser for ten minutes, as `bing`'s already were; the other backend's first pages are still read without one.

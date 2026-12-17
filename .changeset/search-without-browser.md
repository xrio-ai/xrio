---
"xrio-ai": minor
---

Search answers sooner without a proxy. For most queries on the `bing` backend, the first results page is now read without a browser, by a client of the Engine's own, over one connection the Engine keeps open across Searches, and only up to the end of its results. The per-site interval applies to each such request when one is set, a quick follow-up included. On a Linux server, warm and without a proxy, over 50 varied queries asked one at a time 3 s apart with the default 1 s per-site interval, measured at `c7104e997`, before a quick follow-up lost its exemption from that interval, the 40 Searches answered this way took a median of 275 ms (p95 295 ms), and all 50 a median of 277 ms (p95 742 ms), the rest being read in a browser as the next paragraphs say.

That client sends a normal desktop Chrome user agent of the installed browser's version, by Abed's choice: "We should send a normal browser user agent". It asks in US English, and the page's URL carries the exit's language and country as Bing's own settings (`setlang`, `cc`), where the Search names none of its own, so that a Search from France still gets Bing's French page. The Engine learns them from the Sessions that serve pages, with none of its own: until a Session has shown them, and where Sessions present the machine rather than a Persona, as on macOS and Windows, Searches are read in a browser, as before. Its TLS handshake and HTTP/2 settings are Node's, not a browser's, which a site can tell.

It reads a Search that names no language, or an English one; a Search in another language is read in a browser, as before.

On such a Search, no result has sitelinks, on any query; a result's snippet may quote another passage of its page than the page a browser gets quotes; the questions people also ask may be missing; on a query the classifier doesn't recognize as an answer-box kind, no answer box, as for a weather query in another language, such as `météo Paris`; and the related searches may be missing or empty. Queries the classifier recognizes as asking for a currency's conversion, the weather or a fact, queries that use search syntax, Searches with a country, Searches that want more than 10 results, later results pages, other backends, and Searches through a proxy are read in a browser, as before. A page the site refuses, or that cannot be read clean, is read in a browser within the same Search; after a page that is no results page, as a check the site asks a client to pass, first pages are read in a browser for ten minutes.

For a first results page read this way, `meta` keeps its types but reads differently:

- `meta.pages[0].session.id` is the id of the Engine's kept connection, not of a browser Session.
- `meta.pages[0].session.os` is `windows`, the operating system the client's user agent presents, and there is no `exitCountry`.
- `meta.pages[0]` has `mode: "http"`, `attempts: 1` and `verdict: "ok"`.
- `meta.cost.browserMs` counts nothing for that page, and `meta.cost.bytes` counts its body up to where reading stopped.

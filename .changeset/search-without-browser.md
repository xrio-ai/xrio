---
"xrio-ai": minor
---

Search answers sooner without a proxy. For most queries on the `bing` backend, the first results page is now read without a browser, by a client of the Engine's own that names itself `xrio` and its version, over one connection the Engine keeps open across Searches, and only up to the end of its results. Numbers on build-server follow.

The page is asked for in the languages a Session on the machine's exit presents. The Engine learns them in the background, with the same check a Session makes, keeps them for five minutes, and checks again after the site does not answer on the network. Until the first check has learned them, Searches are read in a browser, as before.

On such a Search, the sitelinks of a navigational query and the questions people also ask may be missing; on a query the classifier doesn't recognize as an answer-box kind, no answer box; and the related searches may be missing or empty. Nothing else in a Search changes: queries that ask for a currency's conversion, the weather or a fact, queries that use search syntax, Searches with a country, Searches that want more than 10 results, later results pages, other backends, and Searches through a proxy are read in a browser, as before. A page the site refuses, or that cannot be read clean, is read in a browser within the same Search; after a page that is no results page, as a check the site asks a client to pass, first pages are read in a browser for ten minutes.

For a first results page read this way, `meta` keeps its types but reads differently:

- `meta.pages[0].session.id` is the id of the Engine's kept connection, not of a browser Session.
- `meta.pages[0].session.os` is the machine's own operating system, since the client presents none, and there is no `exitCountry`.
- `meta.pages[0]` has `mode: "http"`, `attempts: 1` and `verdict: "ok"`.
- `meta.cost.browserMs` counts nothing for that page, and `meta.cost.bytes` counts its body up to where reading stopped.

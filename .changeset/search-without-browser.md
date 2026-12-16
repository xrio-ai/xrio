---
"xrio-ai": minor
---

Search answers sooner without a proxy. For most queries on the `bing` backend, the first results page is now read without a browser, over one connection the Engine keeps open across Searches, and only up to the end of its results. Numbers on build-server follow.

On such a Search, the sitelinks of a navigational query and the questions people also ask may be missing, and so may an answer box other than a currency's conversion, the weather or a fact, and the related searches may be missing or empty. Nothing else in a Search changes: queries that ask for a currency's conversion, the weather or a fact, queries that use search syntax, Searches with a country, Searches that want more than 10 results, later results pages, other backends, and Searches through a proxy are read in a browser, as before. A page the site refuses, or that cannot be read clean, is read in a browser within the same Search.

In the answer of a Search read so, `meta.pages[0].session.id` names the Engine's connection rather than a browser Session, its `os` is the one the connection's `user-agent` presents, and `meta.cost` counts no browser time for that page.

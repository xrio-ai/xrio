---
"xrio-ai": patch
"xrio-contract": patch
---

The description of a Search's `backend`, of the REST API's `/v1/search`, of `--backend` and of `--search-backend` now names every case in which a Search that names no backend goes to the other backend: beside a refusal, a page that cannot be read and a page the site's limits hold past the time left, a results page that, fetched once more, does not answer the query was missing. The served descriptions also now say when such Searches start on the other backend for ten minutes, and that one that ends there without results is tried once more on the first, as the skill file and the contract's comments said. The skill file now says exactly which Searches count toward that, and that a site's `Retry-After` past a search's time sends a search that names no backend on to the other backend rather than ending it. Searches behave as before.

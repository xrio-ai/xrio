---
"xrio-ai": patch
"xrio-contract": patch
---

The description of a Search's `backend`, of the REST API's `/v1/search`, of `--backend` and of `--search-backend` now names every case in which a Search that names no backend is tried once more on the other backend: a results page that twice does not answer the query was missing beside a refusal, a page that cannot be read and a page the site's limits hold past the time left. The skill file says the same where it says when Searches start on the other backend for ten minutes. Searches behave as before.

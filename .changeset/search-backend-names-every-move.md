---
"xrio-ai": patch
"xrio-contract": patch
"xrio-sdk": patch
---

The description of a Search's `backend`, of the REST API's `/v1/search`, of `--backend` and of `--search-backend` now names every case in which a Search that names no backend goes to the other backend: beside a refusal, a page that cannot be read and a page the site's limits hold past the time left, a results page that, fetched once more, is not taken as an answer to the query was missing. They also now say when such Searches start on the other backend for ten minutes, counting only Searches that start on the first backend and end while it is not held, and that one that ends there without results is tried once more on the first. Where the descriptions of a Search, of the `blocked` error and of the SDKs' `search` said that a refused page, or a site's `Retry-After` past the Search's time, ends the Search, they now say that a Search that names no backend may go on to the other backend instead. The descriptions of `/v1/search` and of the SDKs' `search` now say that a page read first as the server sent it is fetched once more in a browser when the site refused it, where the site's limits and the Search's time allow. Searches behave as before.

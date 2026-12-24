---
"xrio-ai": patch
"xrio-contract": patch
---

A Search that names no backend now goes on to the other backend at once when its first results page, read as the server sent it, answers another query: its results are about something else, or titled in another script, or the query the page shows is another. Before, it first asked for the same page in a browser, which through some proxies' exits came back unusable for nearly every query on some days and added about 7 seconds before the other backend was asked. A Search that names its backend still asks for the page in a browser, since it has no other backend to go on to, and a Search whose first page answers its own query is unchanged. The description of a Search's `backend`, and of `--backend` and `--search-backend`, now names every case in which a Search that names no backend moves to the other one, a results page that twice does not answer the query and a first page as sent that answers another query among them.

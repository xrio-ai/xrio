---
"xrio-ai": patch
---

A Search without a proxy no longer pays for a request without a browser on every query where the search engine answers that request off topic. In some markets, `bing` answers the Engine's own client with results about something else on nearly every query, and each such Search first read that page and then read the page again in a browser. Now, after two such pages in a row for the exit's language and country, Searches there read their first page in a browser for ten minutes, as they already do after a page that is no results page. Other markets, and Searches whose pages read clean, are unchanged.

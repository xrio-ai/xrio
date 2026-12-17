---
"xrio-ai": patch
---

A Search without a proxy no longer pays for a request without a browser on every query where the search engine answers that request off topic. In some markets, `bing` answers the Engine's own client with results about something else on nearly every query, and each such Search first read that page and then read the page again in a browser. Now, after two such pages in a row in one language and country, every Search in that language and country reads its first page in a browser for ten minutes, as Searches already do after a page that is no results page; a query whose page would have read clean waits out the ten minutes too. Other languages and countries, and a market whose pages read clean, are unchanged.

---
"xrio-ai": patch
---

A Search on the `bing` backend can now answer from a first results page the search engine reached by redirecting its first load. Before, every such page was refused: the Search asked for the page once more, and ended `Blocked` when that page came the same way. Such a page is now read when its search box shows the query asked, its results pass the checks a page read without a browser gets, and the first result and at least half of them hold every word of the query in their title or snippet, all but one for a query of three words or more. A later page reached so, a page of a query that uses search syntax, and a page that fails any of these checks are still refused, as before.

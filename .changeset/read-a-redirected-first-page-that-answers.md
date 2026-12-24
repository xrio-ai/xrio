---
"xrio-ai": patch
---

A Search on the `bing` backend can now answer from a first results page the search engine reached by redirecting its first load. Before, every such page was refused: the Search asked for the page once more, and ended `Blocked` when that page came the same way. Such a page is now read when its search box shows the query asked, its results pass the checks a page read without a browser gets, and the first result and at least half of them hold each word of the query in their title or snippet, all but one for a query of three such words or more. The words counted leave out common words such as "the", "what", "in" or "to", unless the query writes one in capitals, as an abbreviation such as "IT" or "ME", and count a short word such as "UK" only as a whole word. A later page reached so, a page of a query that uses search syntax, and a page that fails any of these checks are still refused, as before.

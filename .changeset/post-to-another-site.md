---
"xrio-ai": patch
---

A page fetched in a browser Mode is read sooner when it sends POSTs that another site never answers, as a page does when it reports to analytics or ad services. A POST still waiting for its answer used to count as in flight however long it took, so one such POST held the wait for the page's network to go idle for its full 5 seconds, and three of them kept the page's network from going quiet after its load, so it was read only at its deadline. Now a POST to another site than the page's, by registrable domain, that has had no answer for two seconds no longer counts, as a beacon already did, until its answer comes: an answer that comes later, while the page is still waited on, is waited for with the data it brings, as is one that comes within the two seconds. A POST to the page's own site, as to its own API, still counts until it is answered.

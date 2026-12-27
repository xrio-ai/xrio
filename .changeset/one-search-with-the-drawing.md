---
"xrio-ai": patch
---

A Fetch that asks the browser what it drew of a page, for the region around the page's heading, a listing under it or the other cards of a listing, now renders the page again with the answer faster: the render again makes one search for the page's main content, where it made two before and set the first one's result aside. On large made-up pages it took about half the time; on pages a browser read, the median render again took a third less. The Markdown and text are the same.

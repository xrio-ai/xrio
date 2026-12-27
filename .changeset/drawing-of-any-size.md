---
"xrio-ai": patch
---

A Fetch now asks the browser what it drew of a page of any number of elements. A page a browser drew that holds more than 15,000 elements now gets, in its main content, the region around the page's heading, a listing under that heading and the other cards of its listing, with what the page hides left out, where before it gave Readability's pick alone. Asking and rendering again add time on such a page: on made-up pages whose cards were left out, about a second at 50,000 elements and about three at 150,000. Where what the browser drew cannot be had in the time a Fetch keeps for it, or is too large, the page gives its pick alone, as before.

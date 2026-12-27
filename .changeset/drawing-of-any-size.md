---
"xrio-ai": patch
---

A Fetch no longer stops asking the browser what it drew of a page at 15,000 elements. A page a browser drew that holds more now gets, in its main content, the region around the page's heading, a listing under that heading and the other cards of its listing, with what the page hides left out, where before it gave Readability's pick alone. A page of more than 250,000 elements once cleaned is still not asked about, nor is one whose answer is too large or comes too late. Asking and rendering again add time on such a page: on made-up pages whose cards were left out, about a second at 50,000 elements and two to three at 150,000. Where what the browser drew cannot be had, the page gives its pick alone, without a listing read under its heading, which no main region vouches for, and where the browser gives no answer, that render warns of what it leaves out, as a read that asks the browser nothing does, on a page of any size.

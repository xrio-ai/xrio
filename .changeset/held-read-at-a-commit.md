---
"xrio-ai": patch
---

A page fetched in a browser Mode that goes on to another page once the data it asked for has come is no longer read before that page has had its time to settle, when that page's answer comes late. The browser holds reads of the page while it navigates, and when it committed the next page while such a read was out past the wait's first bound, the wait for the first page's network to go idle ended there as if that bound had run out, and gave the next page no time to settle: one that draws its content once it loads could be read before it had drawn. Now the wait reads the page again once it has committed another page, and ends on that page once the browser answers a read before the wait's last bound; that page then gets the same time to settle as any page the wait goes on to.

---
"xrio-ai": patch
---

A page fetched in a browser Mode with no wait condition and no actions, first read with no content and then drawn in place before it had loaded, is now read with the content it draws from data it asks for once it has loaded. This happens when a page goes on to another document just after it settles, as a refusal that sends its visitor on does, and that document draws its frame while a picture still holds its load. Such a page used to be read the moment its frame appeared, with that frame's text alone. Now it is first given until it has loaded and its network has gone quiet, and then waited on until its network is idle, within the same 5-second bound and share of the page's time left as the wait on any other page's network. A page drawn so that asks for nothing after its load is read once it has loaded, about half a second later than before.

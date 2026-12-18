---
"xrio-ai": patch
---

A page fetched in a browser Mode with no wait condition and no actions that is first read with no content, and then draws its frame while the Retry Rules wait for its content, is now read with the content it draws from data it asks for a moment later. The page used to be read as soon as its frame appeared, when its network was often still idle because its scripts had not yet asked for that data, so it came back with its menu or banner alone, or with no text. Now it is waited on for half a second at least after its frame appears, and until the requests it sends in that time have their answers, within the same 5-second bound and share of the page's time left as the wait on any other page's network.

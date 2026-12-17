---
"xrio-ai": patch
---

A Fetch in `headless` or `headed` Mode now reads a page whose body shows nothing but one frame as large as the page as its reader sees it: the frame's own document is judged, and the Formats are made of it. A site may serve its refusal that way, with the page itself holding only the frame. Such a page used to come back as a success with empty Markdown. It is now `blocked`, or whichever block the frame's document is, and the Retry Rules act on it. The frame's document is judged with its own status when the browser reports one, and with the page's otherwise. A page with a frame among its own content, or with a frame smaller than the page, is read as before.

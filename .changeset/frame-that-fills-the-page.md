---
"xrio-ai": patch
---

A Fetch in `headless` or `headed` Mode now reads a page whose body shows nothing but one frame as large as the page as its reader sees it: the frame's own document is judged, and the Formats are made of it. A site may serve its refusal that way, with the page itself holding only the frame. Such a page used to come back as a success with empty Markdown. It is now `blocked`, or whichever block the frame's document is, and the Retry Rules act on it. The frame's document is judged with its own status when the browser reports one, and with the page's otherwise; a page refused with 401, 403, 405, 429 or 202 keeps that status when its frame's is none of those. The frame's links resolve as the browser resolves them. A page with a frame among its own content, or with a frame the page clips, covers or draws smaller than the viewport, is read as before. A `waitFor` text condition still reads the page's own document, not the frame's.

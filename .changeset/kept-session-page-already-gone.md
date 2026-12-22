---
"xrio-ai": patch
---

A Search now keeps its Session for the next Search when the page the last Search held has already gone by the time the Session is readied. Before, when that page had closed but the Engine had not yet read that it had gone, as can happen when Searches follow one another closely on a busy machine, the browser's answer that it had no such page was read as a refusal to close it. The kept Session was then given up, and the next Search started a new one, which costs a new Session's time and may leave from another Exit IP. Now, when the browser answers that it did not close the page, the Engine asks it whether it still has the page: a page it no longer has counts as closed, and one it still has gives the Session up, as before.

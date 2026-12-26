---
"xrio-ai": patch
---

A Search no longer ends `Blocked` on a search engine's first page that shows only a few results beside its own answers, such as a block of videos, where the page links to its next page and shows related searches, as the engine's full page does, and came by no redirect. Such a page is judged by every other check, and returned when it passes them. When a Search wants more results than such a page, or any clean first page read as the server sent it, holds, the page a browser builds is still asked for in its place; if that page fails, the first page's results are returned and the Search reads its later pages as usual, and a later page that then fails ends the Search with the results it has, instead of `Blocked`.

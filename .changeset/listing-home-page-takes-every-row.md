---
"xrio-ai": patch
---

Markdown and text now hold the whole page when the main content found does not read as prose and shows less than a quarter of the page's text, however long it is. On a home page made of several rows of cards under a long menu, such as a ticket site's rows of concerts, games and shows, Xrio could take one row, of more than 1,000 characters, for the page's content, and a Fetch returned that row alone. The rule for a sliver, which gives the whole page for a main content under 1,000 characters on a page that shows more than four times as much, now gives it too, at any length, for one most of whose text is in no block that holds a sentence, as cards' names, dates, venues and prices are, so a Fetch of such a page returns all its rows. An article, a documentation page or a forum thread reads as prose, whatever its links, and is read as before. The description of `fullPage` says so.

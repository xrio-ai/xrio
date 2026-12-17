---
"xrio-ai": patch
---

**Markdown and text now hold the whole page when the main content found is only a sliver of it, or a dialog over it.** On a page that isn't an article, such as a store's front page, a profile or a listing, the main content Xrio found could be a sliver of what the page shows: a promotion, the links that skip to the content, one video's caption, or the cookie banner. A Fetch then returned that sliver alone. Now, when the main content found is under 1,000 characters of text and under a quarter of the page's text, or is mostly the text of a dialog shown over the page (a `<dialog>`, or an element with the `dialog` or `alertdialog` role or `aria-modal="true"`), Markdown and text cover the whole page instead, its menus and footer included, as `fullPage: true` gives them.

An article, a documentation page or a forum thread keeps its main content as before. On such pages, main content is longer than that or holds more of the page. Some short product pages now come back whole, where before they came back as their description alone.

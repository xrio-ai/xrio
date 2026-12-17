---
"xrio-ai": patch
---

**Markdown and text now hold the whole page when the main content found is only a sliver of it, or a dialog over it.** On a page that isn't an article, such as a store's front page, a profile or a listing, the main content Xrio found could be a sliver of what the page shows: a promotion, the links that skip to the content, one video's caption, or the cookie banner. A Fetch then returned that sliver alone. Now Markdown and text cover the whole page instead, its menus and footer included, as `fullPage: true` gives them, in two cases:

- the main content found shows under 1,000 characters of text, and under a quarter of the text the whole page shows (a menu the page keeps hidden doesn't count);
- the main content found is mostly the text of a dialog shown over the page: an open `<dialog>`, or an element with the `dialog` or `alertdialog` role or `aria-modal="true"`.

A short article on a page that shows four times as much text, such as a news brief under long lists of links, now comes back whole too, and so do some short product pages that came back as their description alone. On the articles, documentation pages and forum threads it was measured on, the main content was longer than that or held more of the page, and came back as before.

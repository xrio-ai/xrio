---
"xrio-ai": minor
---

**Markdown and text now hold the whole page when the main content found is only a sliver of it, or a dialog over it.** On a page that isn't an article, such as a store's front page, a profile or a listing, the main content Xrio found could be a sliver of what the page shows: a promotion, the links that skip to the content, one video's caption, or the cookie banner. A Fetch then returned that sliver alone. Now Markdown and text cover the whole page instead, its menus and footer included, as `fullPage: true` gives them, in two cases:

- the main content found shows under 1,000 characters of text, and the whole page shows more than four times as much (text a reader doesn't see doesn't count: inside a closed `<dialog>`, inside a closed `<details>` but for its summary, or in an element with the `hidden` attribute, `aria-hidden="true"`, or an inline style of `display: none` or `visibility: hidden`);
- most of the main content found is text of a dialog shown over the page: an open `<dialog>`, or an element with the `dialog` or `alertdialog` role or `aria-modal="true"` that the page shows. A closed `<dialog>` is never taken for the main content.

A short article under 1,000 characters on a page that shows more than four times as much text, such as a news brief under long lists of links, now comes back whole too, and so do some short product pages that came back as their description alone. This changes what `fullPage: false`, the default, returns for such pages: a caller that relied on getting the main content alone there now gets the whole page, and no option brings the sliver back.

Measured on 49 real pages of five kinds, each scored by its words against the main text a person would pick:

- **Articles and forum threads** score exactly as before, and **documentation pages** within 0.002: one Japanese page's F1 rose from 0.85 to 0.86.
- **Listings:** recall rises from 0.49 to 0.69 and F1 from 0.39 to 0.48, averaged per page.
- **Product pages:** recall rises from 0.71 to 0.79 and F1 falls from 0.44 to 0.40, as one product page now comes back whole.
- **All pages:** recall rises from 0.735 to 0.788 and F1 from 0.688 to 0.699, averaged per page. Pooling every page's words, F1 goes from 0.840 to 0.832, from the menus a whole page brings.

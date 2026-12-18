---
"xrio-ai": patch
---

Markdown and text now hold the whole page when the main content found is mostly the page's footer, or mostly outside the main region the page marks. On a home page made of cards and links, such as a store's or a listings site's, the only paragraphs can be the footer's legal notices or a cookie notice, and Xrio took them for the page's content. A Fetch then returned the footer or the notice alone, which the rule for a sliver let through when it showed over 1,000 characters, or more than a quarter of the page's text. Now the whole page is given instead, as `fullPage: true` gives it, when most of the main content found is:

- the page's footer: an element with the `contentinfo` role, a `<footer>`, or an element whose class or id names a footer, such as `site-footer`. It counts only outside every `<article>`, `<aside>`, `<main>`, `<nav>` and `<section>`, whose own footer it would be, when it holds no `<article>`, `<main>` or `<h1>`, and while it shows less than half of the page's text, so that a wrapper whose class names the footer it keeps in view is not taken for one;
- outside the `<main>`, or the element with the `main` role, that the page shows, when the page has one that shows text, as a cookie notice is that a page shows over its content without a dialog's role.

On 49 real pages of five kinds, each scored by its words against the main text a person would pick, every score is the same as before. Of 102 other real pages, only a home page that came back as its footer now comes back whole.

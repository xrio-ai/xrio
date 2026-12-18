---
"xrio-ai": patch
---

Markdown and text now hold the whole page when the main content found is mostly the page's footer, or mostly outside the main region the page marks. On a home page made of cards and links, such as a store's or a listings site's, the only paragraphs can be the footer's legal notices or a cookie notice, and Xrio took them for the page's content. A Fetch then returned the footer or the notice alone, which the rule for a sliver let through when it showed over 1,000 characters, or more than a quarter of the page's text. Now the whole page is given instead, as `fullPage: true` gives it, when most of the main content found is:

- the page's footer: an element with the `contentinfo` role, a `<footer>`, or an element whose class or id names a footer, such as `site-footer`. It counts only when it holds no `<h1>`, `<article>` or `<main>`, outside every `<article>`, `<aside>`, `<main>`, `<nav>` and `<section>`, whose own footer it would be, and while it shows less than half of the page's text. So a wrapper whose class names the footer it keeps in view, such as `has-sticky-footer`, is not taken for one when it holds the page's `<h1>` or `<main>`, or more than half of its text; one that holds neither and less than half of the text, with the page's `<h1>` outside it, is;
- outside the `<main>`, or the element with the `main` role, that the page shows with text in it, as a cookie notice is that a page shows over its content without a dialog's role. What the page marks `aria-hidden="true"` stays unseen here, as elsewhere, unless a modal dialog is shown over it, and in `headless` Mode, where the page's scripts ran, a `<main>` inside a `<noscript>` does not count.

On 49 real pages of five kinds, each scored by its words against the main text a person would pick, every score is the same as before. Of 102 other real pages, only a home page that came back as its footer now comes back whole.

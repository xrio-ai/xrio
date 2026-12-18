---
"xrio-ai": patch
---

Markdown and text now hold the whole page when the main content found is mostly the page's footer, or a notice fixed over the page. On a home page made of cards and links, such as a store's or a listings site's, the only paragraphs can be the footer's legal notices or a cookie notice, and Xrio took them for the page's content: a Fetch returned the footer or the notice alone, though it shows over 1,000 characters, or more than a quarter of the page's text, which the rule for a sliver lets through. Now the whole page is given instead, as `fullPage: true` gives it, when most of the main content found is the text of:

- the page's footer: an element with the `contentinfo` role, or a `<footer>`, or an element whose class or id names a footer, such as `site-footer`, that is outside every `<article>`, `<aside>`, `<main>`, `<nav>` and `<section>`, whose own footer it would be;
- an element its inline style fixes over the page, with `position: fixed`, as a cookie notice without a dialog's role often is, which now counts as a dialog shown over the page.

Either counts only while it shows less than half of the page's text, so a wrapper around the whole page that is fixed in place, or whose class names the footer it keeps in view, is not taken for one. On 49 real pages of five kinds, each scored by its words against the main text a person would pick, every score is the same as before. Of 102 other real pages, only a home page that came back as its footer now comes back whole.

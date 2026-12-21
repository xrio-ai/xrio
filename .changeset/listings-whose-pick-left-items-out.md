---
"xrio-ai": patch
---

A Fetch's main content gives a listing page's items in two more cases where it gave only some of them. When the main content found on such a page is built around the listing and then leaves most of its items out, as it leaves out cards whose text is mostly their link and keeps the few with a description, the main content is now the listing, every item with its title's link. And a post of a feed that holds headings of its author's own, such as "Original" and "Update", no longer counts as the page's own article, so a feed whose longest post holds them gives the feed's posts, not that one post. An item still counts as the page's own article when it holds a main region, or an `<h1>` most of whose words are the page's title's, read in any script; on a page with no title, any `<h1>` does, as before.

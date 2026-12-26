---
"xrio-ai": patch
---

A Fetch's main content now reads a page's listing that stands under the page's own heading outside the main region the page marks, as a category's cards above a buying guide that is all the page keeps in its `<main>`, where before those cards were left out as if they were the page's frame. Where the page's heading, which names it by its title, stands outside every main region, listings between that heading and the end of the main region are read as the page's own, and follow the main content as other listings do; a column after the main region, a heading that names something else, or a `<main>` that holds the page's heading leaves everything as it was.

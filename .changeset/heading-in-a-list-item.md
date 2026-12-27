---
"xrio-ai": patch
---

In a Fetch's Markdown, a heading inside a list item now stands on a line of its own, with a blank line and the item's indent before and after it, unless it is first or last in its item. Before, it was written on the line of what stood before it in the item, as a card's label or picture, so its `#` marker read as text, not as a heading. Whatever followed it in the item, as a byline, stayed on its line and read as part of the heading, at times joined to its last word with no space. Ordered and nested lists take their own item's indent. An empty heading inside a list item, which shows nothing, now writes nothing where it wrote a stray `#` marker. Where a line now starts with a `-`, `[` or `>` from the page, it is escaped so that it reads as text. No word, link or picture is added or left out, and the Text format and the other Formats are unchanged.

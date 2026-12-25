---
"xrio-ai": patch
---

A Fetch's main content can now keep every item of a listing whose cards link through a picture or a link drawn over the card, named by its `aria-label`, with the title written beside it as plain text. Before, such a listing was not found, so a main content picked from one of its items was given without the other items. Such a link counts as an item's title link only where the item has no link that shows text, so a post's icon button, as one to edit it, is not taken for its title. A link drawn over a card is written as the link of the card's heading that shows its label, so the title comes once, not twice. Where a listing's items, or other elements drawn with their tag and class, are titled only so, the listing takes those elements only where their title sits where its own items hold theirs, so a site's menu or a set of category tiles drawn with the same class is not given with the items.

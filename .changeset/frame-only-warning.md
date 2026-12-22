---
"xrio-ai": minor
"xrio-contract": minor
"xrio-sdk": minor
---

A Fetch's result now warns when the page showed little but its header, menus, side panels and footer: `meta.warnings` holds `frameOnly` when a page read as `ok` shows at most 200 characters outside them and at most 1,500 in all. An app that had not yet drawn its content when it was read shows so, as do an empty search, an error and a sign-in page. The Verdict does not change. A caller that expected more can fetch the page again with a wait for what it expects. The MCP server says so in the result's header, and the Python SDK's `Meta` has a `warnings` field. A page whose content is an image or a canvas, and a short page whose own text is no longer than that, are flagged too; a page that shows more than 200 characters outside its frame is not, however little of it is the content. A page whose content is in a frame is judged by the frame's own document where a browser reads a frame that fills the page in the page's place; otherwise it is judged by its own document, which holds none of the frame's text, so it is flagged when its own text is within both bounds. The check reads the page's HTML, so text a stylesheet hides counts as shown, while a `<noscript>` fallback and a canvas's fallback do not where the page's scripts ran.

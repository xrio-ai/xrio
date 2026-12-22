---
"xrio-ai": minor
"xrio-contract": minor
"xrio-sdk": minor
---

A Fetch's result now warns when the page showed little but its header, menus, side panels and footer: `meta.warnings` holds `frameOnly` when a page read as `ok` shows at most 200 characters outside them and at most 1,500 in all. An app that had not yet drawn its content when it was read shows so, as do an empty search, an error and a sign-in page. The Verdict does not change. A caller that expected more can fetch the page again with a wait for what it expects. The MCP server says so in the result's header, and the Python SDK's `Meta` has a `warnings` field. A page whose content is an image, a canvas or a frame's own document, and a short page whose own text is no longer than that, are flagged too; a page that shows more than 200 characters outside its frame is not, however little of it is the content. The check reads the page's HTML, so text a stylesheet hides counts as shown, and a `<noscript>` fallback does not where the page's scripts ran.

---
"xrio-ai": minor
"xrio-contract": minor
---

A Fetch's result now warns when its main content holds a small share of the page, whatever the page's heading: `meta.warnings` holds `smallShareOfPage` when Markdown or text of the main content hold under 30% of the words the page shows outside its header, menus, footer and side panels, a side panel counted where it holds the heading that names the page, as when a listing's page gave a block of prose beside its items and not the items. `headingContentLeftOut` reads only the part of the page around a heading that names it, so a page whose heading names it otherwise, or whose items stand outside that part, carried no warning. A short article on a page of long surroundings is flagged too; a caller that wants the rest can fetch the page again with `fullPage`. Plain `xrio fetch` says it on standard error, and the MCP server under the Verdict.

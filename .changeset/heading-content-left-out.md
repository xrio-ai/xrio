---
"xrio-ai": minor
"xrio-contract": minor
"xrio-sdk": minor
---

A Fetch's result now warns when its main content leaves out most of what the page shows under its own heading: `meta.warnings` holds `headingContentLeftOut` when Markdown or text of the main content hold under half of the words shown in the part of the page around that heading, the `<h1>` that names the page, and the main content found. On a page whose content stands in several blocks, such as a product's description beside its details and reviews, or a thread's first post beside its replies, the main content can be one of them. The result does not change. A caller that wants the rest can fetch the page again with `fullPage`. About three pages flagged in ten are whole, their heading's part holding a side rail, a byline or a membership ask as well. A page whose missing part stands outside the part around its heading is not flagged, nor one with more than 250,000 elements, nor one that names itself in no `<h1>`. The check costs a second search of the page for its main content, on the pages whose main content holds under half of the words they show outside their header, menus, side panels and footer. The MCP server says so in the result's header, and the Python SDK's `ResultWarning` names it.

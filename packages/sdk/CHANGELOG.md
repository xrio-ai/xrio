# xrio-sdk

## 0.7.1

### Patch Changes

- 5493b30: The description of a request's `persona.os`, the help of `--os`, the Python SDK's description of a Persona's `os` and the skill file `xrio skill install` writes now say which operating system a Session presents when the request names none, Linux on a Linux machine that fits only a Linux device of Xrio Browser's Persona library among them, and that a fetch for a system the Session cannot present fails rather than being given another. Sessions present as before.
- Updated dependencies [5493b30]
  - xrio-contract@0.7.1

## 0.7.0

### Minor Changes

- 0df0fd8: A Search's answer now says when its results are for a corrected spelling of the query: `data.correctedQuery` names the spelling the search engine's first results page said it shows results for, as it does for a typing slip. The results then begin with that page's, and any later page's follow; when the Search set that page aside for holding fewer results than it wants, they begin with those of the page a browser built in its place, which were judged against that spelling. It is absent when the results are for the query as asked, and when a page names a different query rather than a spelling of it. `xrio search` writes it under the line that counts the results, as `Results for the corrected spelling: <text>`, and the MCP search tool's answer gives it under its own heading.

### Patch Changes

- f369c90: The description of a Search's `backend`, of the REST API's `/v1/search`, of `--backend` and of `--search-backend` now names every case in which a Search that names no backend goes to the other backend: beside a refusal, a page that cannot be read and a page the site's limits hold past the time left, a results page that, fetched once more, is not taken as an answer to the query was missing. They also now say when such Searches start on the other backend for ten minutes, counting only Searches that start on the first backend and end while it is not held, and that one that ends there without results is tried once more on the first. Where the descriptions of a Search, of the `blocked` error and of the SDKs' `search` said that a refused page, or a site's `Retry-After` past the Search's time, ends the Search, they now say that a Search that names no backend may go on to the other backend instead. The descriptions of `/v1/search` and of the SDKs' `search` now say that a page read first as the server sent it is fetched once more in a browser when the site refused it, where the site's limits and the Search's time allow. Searches behave as before.
- Updated dependencies [f369c90]
- Updated dependencies [0df0fd8]
- Updated dependencies [b060951]
  - xrio-contract@0.7.0

## 0.6.0

### Minor Changes

- 7a81228: A Fetch that ends with the error `Blocked` now carries the page the site refused by default, in the error's `page`: what the site answered in place of the page asked for, in the request's Formats, with its Screenshot when the request asks for one. A caller can then read why it was turned away without asking again. This is a breaking change to a default. `blockedPage` is now `true` unless a request sets it, for a Fetch of one URL or of several, and for each page of a Batch or a Crawl, whose jobs keep the refused page with the page's error. The text is never in `data`, so a caller that reads only results gets what it got before, but for the cases below: a refusal that the page itself replaces while a Screenshot is drawn, and a Batch or a Crawl at its storage bound. Set `blockedPage: false`, or `blocked_page=False` in the Python SDK, to leave the page out as before. Reading the page costs little: it is read into the request's Formats once the Fetch's last attempt has been judged a block, before the error is returned, and on local pages it added 1 to 3 ms, 24 to 38 ms with a viewport Screenshot, and 57 to 74 ms with a whole-page one.

  One Fetch now ends otherwise, because of the default. A request asks for a Screenshot, and the site's refusal goes on to the page itself while that Screenshot is drawn. With a whole-page Screenshot this is common, since drawing the whole page resizes it; with a viewport one it happens when the refusal goes on by itself, as on a timer, while the image is taken. The Fetch now waits for the document that replaced the refusal, judges it, and returns that page as its result. Before, it ended the attempt as blocked before drawing, and so the Retry Rules tried again. On a local page, this took one attempt and about 16 seconds where it had ended `Blocked` after three attempts and 42 seconds. When the page it goes on to is not drawn in the time the request keeps for its Screenshot, or its capture is never answered, the Fetch now ends `Timeout` as that page would on its own, where it ended `Blocked`. The page it goes on to is taken on as the page, the request's actions included, so an action that fails there ends the Fetch `ActionFailed`, where it ended `Blocked` before the action ran. With `blockedPage: false`, or with no Screenshot, each such Fetch ends as before.

  A refusal that goes on to another document at each of its three captures now has the last one waited for and judged too. When that last document is a block, the Fetch ends `Blocked` with it; when it is not, it was never drawn, and the Fetch ends `Blocked` with the refusal before it, as without the refused page. On a local page this added 1.8 seconds to an attempt with no wait on the block, and 0.3 seconds to a Fetch under the default Retry Rules, which took 42 seconds either way. The drawing of a block is held at most the time the request keeps for its Screenshot, 12 seconds for a whole page and 1 second for a viewport at the default `timeoutMs` of 60 seconds, counted from when the block's capture begins, and checked every tenth of a second, so an image answered within that of the bound can still be kept. So a block whose capture is never answered, or whose replacement never comes, ends `Blocked` at most that much later, and a tenth of a second, where without the refused page it ended at once. `blockedPage: false`, or no Screenshot, gives the earlier time.

  A Search and a Map end as before: their errors carry no page. A Crawl's page that goes by itself, as by script, to a page outside the Crawl's scope that refuses it ends `blocked` as before, and its error keeps no page from outside the scope, nor from another host whose robots.txt the Crawl has not read yet, saying so, so that the block is recorded at once. In a Fetch of several URLs, the results' Screenshots are counted before the refused pages' within the room they share, so a refused page's image never costs a result its own. In a Batch or a Crawl, refused pages count toward the bytes the job keeps, as any page's outcome does, so a job that reaches its bound, 32 GiB unless the Engine's settings give another, keeps fewer results, and a Crawl adds fewer of the pages it finds, than with `blockedPage: false` on the job, which leaves them out. A block whose own refused page does not fit is kept without it, saying so where there is room for those words, and as it would be without the page where there is not, so a refused page never costs its own block, and the job goes on with its other pages.

  The MCP server's `fetch` tool gives a refused page after a line that says the site refused the page and that what follows is what it answered in its place, not the page's content, with a `Refused page` line in the header. A later part of a long answer that starts within that page says so too, and the image of a refused page comes right after a line that says it is of the page the site refused for that address, in whichever part of the answer it comes. `xrio fetch` now writes a refused page by default to standard error, between a line that says what it is and a line that ends it, before the block's own line. In the `html` or `rawHtml` Format it writes only a line saying where the page can be read, with `--json` or with `--blocked-page`, since a page's markup can hold a link in forms no line can be cleaned of. Each line of the page comes after `| `, so that none passes for one of `xrio`'s, and each URL's query and user info is cut, a relative link's included. Standard output stays empty and the exit code stays 8, as before. `--blocked-page`, given, writes it to standard output and its Screenshot to `--screenshot`'s file, as before. `--no-blocked-page` leaves it out. `xrio batch` and `xrio crawl` keep it unless `--no-blocked-page` is given.
- 92485b2: A Fetch's result now warns when the page showed little but its header, menus, side panels and footer: `meta.warnings` holds `frameOnly` when a page read as `ok` shows at most 200 characters outside them and at most 1,500 in all. An app that had not yet drawn its content when it was read shows so, as do an empty search, an error and a sign-in page. The Verdict does not change. A caller that expected more can fetch the page again with a wait for what it expects. The MCP server says so in the result's header, and the Python SDK's `Meta` has a `warnings` field. A page whose content is an image or a canvas, and a short page whose own text is no longer than that, are flagged too; a page that shows more than 200 characters outside its frame is not, however little of it is the content. A page whose content is in a frame is judged by the frame's own document where a browser reads a frame that fills the page in the page's place; otherwise it is judged by its own document, which holds none of the frame's text, so it is flagged when its own text is within both bounds. The check reads the page's HTML, so text a stylesheet hides counts as shown, while a `<noscript>` fallback and a canvas's fallback do not where the page's scripts ran.
- 071b049: A Fetch's result now warns when its main content leaves out most of what the page shows under its own heading: `meta.warnings` holds `headingContentLeftOut` when Markdown or text of the main content hold under half of the words shown in the part of the page around that heading, the `<h1>` that names the page, and the main content found. On a page whose content stands in several blocks, such as a product's description beside its details and reviews, or a thread's first post beside its replies, the main content can be one of them. The result does not change. A caller that wants the rest can fetch the page again with `fullPage`. About three pages flagged in ten are whole, their heading's part holding a side rail, a byline or a membership ask as well. A page whose missing part stands outside the part around its heading is not flagged, nor one with more than 250,000 elements, nor one that names itself in no `<h1>`, nor one whose main content holds half or more of the words it shows outside its frame, as a long list can beside one of its items opened in a dialog. Content a page keeps in an `<aside>`, inside its main region or beside it, is read as part of its frame and is not counted, unless the `<aside>` holds the `<h1>` that names the page, so a page whose details or reviews stand in one is not flagged. Where the Engine would render a page a browser read again with what the browser drew, and could not, as when too little time was left, the result carries no such warning. Only the Formats a request asks for are checked: its Markdown, or its text where it asks for no Markdown; a request for neither gets no such warning. On a read `auto` returns early, which gives the page's other text after its main content, the main content alone is checked. The check reads the page's HTML, not what the browser drew: it leaves out text the HTML hides, by the `hidden` attribute, `aria-hidden`, an inline style, or a closed `<dialog>` or `<details>`, though what a page marks hidden behind an open modal dialog counts as shown, and text a browser never draws in place, as a `<datalist>`'s options, the options a collapsed `<select>` keeps until it is opened, and a `<canvas>`'s or a `<noscript>`'s fallback where the page's scripts ran. Text a stylesheet hides counts as shown. The check costs a second search of the page for its main content, on the pages whose main content holds under half of the words they show outside their header, menus, side panels and footer. The MCP server says so in the result's header, and the Python SDK's `ResultWarning` names it.

### Patch Changes

- Updated dependencies [c115254]
- Updated dependencies [3487270]
- Updated dependencies [92485b2]
- Updated dependencies [071b049]
- Updated dependencies [3f4d7f5]
- Updated dependencies [7a81228]
  - xrio-contract@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [375a370]
- Updated dependencies [99155d9]
  - xrio-contract@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [577a060]
- Updated dependencies [a796c89]
- Updated dependencies [81cabd5]
- Updated dependencies [2e1de54]
  - xrio-contract@0.4.0

## 0.3.0

### Patch Changes

- xrio-contract@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [2f1f097]
  - xrio-contract@0.2.0

## 0.1.1

### Patch Changes

- xrio-contract@0.1.1

## 0.1.0

### Patch Changes

- xrio-contract@0.1.0

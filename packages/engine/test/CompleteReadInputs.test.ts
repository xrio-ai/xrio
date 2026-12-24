// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import {
  bytesAsRead,
  caseless,
  lengthOf,
  readMarkup,
  space,
  textAsRead,
  trim,
  wordCountOf
} from "@xrio-ai/content/CompleteReadPage"
import type { Protocol } from "@xrio-ai/driver"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import {
  documentInputs,
  lookRequestsAheadMs,
  markInputs,
  type RequestEvent,
  RequestLog,
  type RequestRecord,
  requestsAheadMs,
  safeGateOpen,
  secondLookInputs,
  widestGateOpen,
  widestGateOpenThroughRead
} from "../src/CompleteReadInputs.ts"
import { CompleteReadScore } from "../src/CompleteReadScore.ts"
import type { Probe } from "../src/CompleteReadSecondLook.ts"
import { completeReadScoreFile } from "../src/Files.ts"

const utf8 = new TextEncoder()

describe("the text rules", () => {
  it("counts a length in code points, and white space as the inputs define it", () => {
    assert.strictEqual(lengthOf("a\u{1f600}b"), 3)
    assert.strictEqual(lengthOf("a\ud800b"), 3)
    assert.strictEqual(trim("\x1c\x85 field notes \u3000"), "field notes")
    assert.strictEqual(trim("\ufefffield notes"), "\ufefffield notes")
    assert.strictEqual(wordCountOf("one\x1ftwo\x85three\ufeff four"), 4)
  })

  it("reads bytes as UTF-8 with replacement, its byte order mark kept, and every line break a line feed", () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8.encode("a\r\nb\rc"), 0xff, 0x0a])
    assert.strictEqual(bytesAsRead(bytes), "\ufeffa\nb\nc\ufffd\n")
    assert.strictEqual(textAsRead("a\ud800\r\nb"), "a\ufffd\nb")
  })

  it("matches without regard to case as the inputs do, i, k and s taking the letters Unicode leads to them", () => {
    const loading = new RegExp(caseless("loading"))
    for (const written of ["LOADING", "Loading", "LOAD\u0130NG", "load\u0131ng"]) {
      assert.isTrue(loading.test(written), written)
    }
    assert.isFalse(loading.test("loadjng"))
    const skeleton = new RegExp(caseless("skeleton"))
    assert.isTrue(skeleton.test("\u017f\u212aeleton"))
    assert.isTrue(new RegExp(caseless("force.com")).test("FORCE.COM"))
    assert.isFalse(new RegExp(caseless("force.com")).test("forcexcom"))
  })
})

/** Markup with a decimal reference of `digits` digits between two paragraphs. */
const withDecimalReference = (digits: number) => `<p>kept</p><p>&#${"1".repeat(digits)};</p><p>lost</p>`

describe("readMarkup", () => {
  it("counts a page's text, tags, scripts and the placeholders it leaves for its scripts", () => {
    const markup = readMarkup(
      [
        "<!doctype html><html><head><title>Field notes</title>",
        "<script type=\"application/ld+json\">{\"headline\": \"A walk\"}</script>",
        "<script id=\"__NEXT_DATA__\" type=\"application/json\">{\"a\": 1}</script>",
        "<script>window.__STATE__ = 1</script><script type=\"module\" src=\"/app.js\" async></script>",
        "<style>p { color: grey }</style></head>",
        "<body><div id=\"root\"></div><div class=\"Shimmer\" aria-busy=\"true\"></div>",
        "<main><h1>Field notes</h1><p>The valley was quiet &amp; cold.</p><ul></ul>",
        "<img src=\"data:image/gif;base64,R0lGOD\"><img loading=\"lazy\" data-src=\"/b.png\">",
        "<a href=\"/next\">Next page</a><noscript> Turn it on </noscript></main></body></html>"
      ].join("\n")
    )
    assert.deepInclude(markup, {
      tags: 19,
      divs: 2,
      textLength: 48,
      textWords: 10,
      empty: 3,
      emptyNamed: 2,
      emptyRoots: 1,
      busy: 1,
      loadingNamed: 1,
      skeletons: 1,
      lazyLoading: 1,
      deferredSources: 1,
      inlineScripts: 1,
      inlineScriptLength: 20,
      externalScripts: 1,
      moduleScripts: 1,
      asyncScripts: 1,
      jsonScriptLength: 30,
      linkedDataLength: 22,
      styleLength: 17,
      noscriptLength: 10,
      links: 1,
      headings: 1,
      images: 2,
      imagesWithoutSource: 1,
      imagesWithDataSource: 1,
      mains: 1,
      lists: 1,
      emptyLists: 1
    })
    assert.deepStrictEqual(markup.jsonTexts, ["{\"a\": 1}"])
    assert.deepStrictEqual(markup.stateTexts, ["window.__STATE__ = 1"])
    assert.deepStrictEqual(markup.linkedDataTexts, ["{\"headline\": \"A walk\"}"])
  })

  it("takes no `/>` as closing an element, and closes elements as their end tags come", () => {
    const markup = readMarkup("<section/><span></span><div><p></div>")
    // The span closes empty; the div's end tag closes the p in it, empty too; the section stays open.
    assert.deepInclude(markup, { tags: 4, empty: 2 })
  })

  it("reads a tag whose quote is never closed as text", () => {
    const markup = readMarkup("<p>one</p><a title=\"x>two")
    assert.deepInclude(markup, { tags: 1, links: 0, textLength: 18, textWords: 3 })
  })

  it("ends a raw text element at its end tag, read without regard to case and before white space", () => {
    const markup = readMarkup("<script>var a = \"</p>\"</SCR\u0130PT\x1c><p>shown</p>")
    assert.deepInclude(markup, { inlineScriptLength: 14, textLength: 5, tags: 2 })
  })

  it("decodes character references by the HTML standard's table and its numeric rules", () => {
    // ∉, then ¬ before "it;", €, nothing for a control character, a replacement character for a surrogate, and &.
    const markup = readMarkup("<p>&notin; &notit; &#128;&#1;&#xD800;&amp</p>")
    assert.deepInclude(markup, { textLength: 10, textWords: 3 })
  })

  it("ends the pass at a decimal reference too long to read, keeping its counts so far", () => {
    assert.deepInclude(readMarkup(withDecimalReference(4_300)), { tags: 3, textLength: 9 })
    assert.deepInclude(readMarkup(withDecimalReference(4_301)), { tags: 2, textLength: 4 })
  })

  it("counts an empty root only where its name is a word of its own", () => {
    const markup = readMarkup(
      "<div id=\"root\"></div><div id=\"approot\"></div><div class=\"app-shell\"></div><div id=\"\u00e9root\"></div>"
    )
    assert.deepInclude(markup, { empty: 4, emptyNamed: 4, emptyRoots: 2 })
  })

  it.prop(
    "reads any markup without failing, its counts consistent",
    [
      Schema.Array(
        Schema.Literals([
          "<",
          ">",
          "</",
          "/>",
          "\"",
          "'",
          "=",
          "!--",
          "-->",
          "&",
          "#",
          ";",
          " ",
          "\r\n",
          "a",
          "div",
          "p",
          "ul",
          "li",
          "img",
          "script",
          "style",
          "title",
          "id=",
          "class=",
          "root",
          "loading",
          "&amp;",
          "&#x",
          "65",
          "\u0130",
          "\u{1f600}"
        ])
      ).check(Schema.isMaxLength(200))
    ],
    ([pieces]) => {
      const markup = readMarkup(pieces.join(""))
      assert.isAtMost(markup.empty, markup.tags)
      assert.isAtMost(markup.emptyRoots, markup.emptyNamed)
      assert.isAtMost(markup.emptyNamed, markup.empty)
      assert.isAtMost(markup.textWords, markup.textLength)
      assert.isAtMost(markup.emptyLists, markup.lists)
    }
  )
})

/** A request's `requestWillBeSent`, of the main frame unless `frameId` says otherwise. */
const sent = (
  requestId: string,
  timestamp: number,
  url: string,
  type: Protocol.Network.ResourceType,
  more: { readonly frameId?: string; readonly redirectResponse?: object } = {}
): RequestEvent => ({
  method: "Network.requestWillBeSent",
  params: { requestId, timestamp, request: { url, method: "GET" }, type, frameId: "F", ...more }
})

const finished = (requestId: string, timestamp: number, encodedDataLength: number): RequestEvent => ({
  method: "Network.loadingFinished",
  params: { requestId, timestamp, encodedDataLength }
})

describe("RequestLog", () => {
  it("records the page's requests in ms after the body end, a redirect ending the request before it", () => {
    const log = new RequestLog()
    const events: ReadonlyArray<RequestEvent> = [
      sent("doc", 10, "http://orchard.example/", "Document"),
      sent("doc", 10.1, "https://www.orchard.example/notes?ref=feed", "Document", { redirectResponse: {} }),
      {
        method: "Network.responseReceived",
        params: { requestId: "doc", timestamp: 10.2, type: "Document", response: { mimeType: "text/html" } }
      },
      finished("doc", 10.5, 5000),
      sent("api", 10.75, "https://api.orchard.example/items.json?token=made-up", "Fetch"),
      finished("api", 11, 900),
      sent("frame", 11, "https://maps.elsewhere.example/embed", "Document", { frameId: "G" }),
      sent("tag", 11.25, "https://cdn.elsewhere.example/tag.js", "Script"),
      { method: "Network.loadingFailed", params: { requestId: "tag", timestamp: 11.5, errorText: "net::ERR_FAILED" } }
    ]
    for (const each of events) log.add(each)
    const common = { method: "GET", frameMain: true }
    assert.deepStrictEqual(log.records(), [
      { url: "http://orchard.example/", sameSite: true, type: "Document", ...common, startMs: -500, endMs: -400 },
      {
        url: "https://www.orchard.example/notes",
        sameSite: true,
        type: "Document",
        ...common,
        mimeType: "text/html",
        encodedBytes: 5000,
        startMs: -400,
        endMs: 0
      },
      {
        url: "https://api.orchard.example/items.json",
        sameSite: true,
        type: "Fetch",
        ...common,
        encodedBytes: 900,
        startMs: 250,
        endMs: 500
      },
      {
        url: "https://maps.elsewhere.example/embed",
        sameSite: false,
        type: "Document",
        method: "GET",
        frameMain: false,
        startMs: 500
      },
      {
        url: "https://cdn.elsewhere.example/tag.js",
        sameSite: false,
        type: "Script",
        ...common,
        startMs: 750,
        endMs: 1000,
        failed: "net::ERR_FAILED"
      }
    ])
  })

  it("times the body end by the browser's report, on the Engine's clock, by the quickest receipt it saw", () => {
    const log = new RequestLog()
    // The document's request reached the Engine 2 ms after its timestamp, and its end 300 ms after its own, as when
    // the renderer is still parsing a long document as its body ends.
    log.add(sent("doc", 10, "https://orchard.example/", "Document"), 5_002)
    log.add(finished("doc", 10.5, 5000), 5_802)
    assert.strictEqual(log.bodyEndedAt(), 5_502)
  })

  it("gives no such moment without the receipts' times", () => {
    const log = new RequestLog()
    log.add(sent("doc", 10, "https://orchard.example/", "Document"))
    log.add(finished("doc", 10.5, 5000))
    assert.isUndefined(log.bodyEndedAt())
  })

  it("counts from the first request when no body end was seen", () => {
    const log = new RequestLog()
    log.add(sent("doc", 3, "https://orchard.example/", "Document"))
    log.add(sent("css", 3.25, "https://orchard.example/a.css", "Stylesheet"))
    assert.deepStrictEqual(log.records().map(({ startMs, endMs }) => ({ startMs, endMs })), [
      { startMs: 0, endMs: undefined },
      { startMs: 250, endMs: undefined }
    ])
  })
})

const request = (more: Partial<RequestRecord> & Pick<RequestRecord, "startMs">): RequestRecord => ({
  url: "https://www.orchard.example/",
  sameSite: true,
  type: "Script",
  method: "GET",
  frameMain: true,
  ...more
})

describe("the read's window on the requests' clock", () => {
  // The body's end reached the Engine 300 ms after the time the browser gives it, and the Engine had the body 98 ms
  // after that report: the requests' clock runs 398 ms ahead of the schedule's, not 98.
  const log = new RequestLog()
  log.add(sent("doc", 10, "https://orchard.example/", "Document"), 5_002)
  log.add(finished("doc", 10.5, 5000), 5_802)
  log.add(sent("api", 10.95, "https://orchard.example/items.json", "Fetch"), 5_952)
  log.add(finished("api", 11.1, 900), 6_102)
  const ahead = requestsAheadMs(5_900, log, 5_802)

  it("runs ahead from the body end the browser timed, not from its receipt", () => {
    assert.strictEqual(ahead, 398)
    assert.strictEqual(requestsAheadMs(5_900, new RequestLog(), 5_802), 98)
  })

  it("withholds a read during which a fetch was pending, which a window from the report's receipt places after it", () => {
    // The fetch was pending from 450 to 600 ms on the requests' clock, during the read from 0 to 100 ms after the
    // Engine had the body, which on that clock is 398 to 498 ms.
    assert.isFalse(widestGateOpenThroughRead(log.records(), { startedMs: 0, endedMs: 100 }, ahead))
    assert.isTrue(widestGateOpenThroughRead(log.records(), { startedMs: 0, endedMs: 100 }, 98))
  })
})

describe("the clocks set again as events come", () => {
  it("moves a read's window with a quicker event received after the schedule was set", () => {
    // Every event up to the body's end reached the Engine 100 ms after its time, and the Engine had the body at once.
    const log = new RequestLog()
    log.add(sent("doc", 10, "https://orchard.example/", "Document"), 5_100)
    log.add(finished("doc", 10.5, 5000), 5_600)
    const atSchedule = requestsAheadMs(5_600, log, 5_600)
    assert.strictEqual(atSchedule, 0)
    // During the read, 1,100 to 1,200 ms after the body on the Engine's clock, which is 1,200 to 1,300 ms on the
    // requests', a fetch the page made at 1,220 ms there reached the Engine 2 ms after its time, and ended at 1,270.
    log.add(sent("api", 11.72, "https://orchard.example/items.json", "Fetch"), 6_722)
    log.add(finished("api", 11.77, 900), 6_772)
    const atRead = requestsAheadMs(5_600, log, 5_600)
    assert.strictEqual(atRead, 98)
    const read = { startedMs: 1_100, endedMs: 1_200 }
    // Set by the clocks as they stood at the schedule, the window is 1,100 to 1,200 ms on the requests' clock, which
    // misses the fetch; set as the events stand once the read has ended, it is 1,198 to 1,298 ms, and holds it.
    assert.isTrue(widestGateOpenThroughRead(log.records(), read, atSchedule))
    assert.isFalse(widestGateOpenThroughRead(log.records(), read, atRead))
  })
})

describe("the gates", () => {
  it("keeps the safe gate shut while a document, script or fetch is pending, in any frame", () => {
    const script = request({ startMs: -200, endMs: 1500 })
    assert.isFalse(safeGateOpen([script], 1000))
    assert.isTrue(safeGateOpen([script], 1500))
    assert.isTrue(safeGateOpen([request({ startMs: 1200 })], 1000))
    assert.isTrue(safeGateOpen([request({ startMs: 100, type: "Image" })], 1000))
    assert.isTrue(safeGateOpen([request({ startMs: 100, failed: "net::ERR_ABORTED" })], 1000))
    assert.isFalse(safeGateOpen([request({ startMs: 100, frameMain: false, type: "Document" })], 1000))
  })

  it("opens the widest gate over scripts and fetches to an analytics host, under its path where one is given", () => {
    const pendingTo = (url: string) => [request({ startMs: 100, url, sameSite: false })]
    assert.isFalse(safeGateOpen(pendingTo("https://script.hotjar.com/modules.js"), 1000))
    assert.isTrue(widestGateOpen(pendingTo("https://script.hotjar.com/modules.js"), 1000))
    assert.isTrue(widestGateOpen(pendingTo("https://s.pinimg.com/ct/core.js"), 1000))
    assert.isFalse(widestGateOpen(pendingTo("https://s.pinimg.com/images/a.js"), 1000))
    assert.isFalse(widestGateOpen(pendingTo("https://hotjar.com.orchard.example/a.js"), 1000))
    assert.isFalse(
      widestGateOpen([request({ startMs: 100, type: "Document", url: "https://script.hotjar.com/" })], 1000)
    )
  })

  it("withholds a DOM read while a fetch it counts was pending at any moment of the read, though it ended before its end", () => {
    // The Engine had the body 200 ms after the browser's report of its end: the DOM's read at 1,000 ms ran from 1,200
    // to 1,250 ms on the requests' clock, its HTML captured first and its layout snapshot after it.
    const read = { startedMs: 1000, endedMs: 1050 }
    const fetchAt = (startMs: number, endMs: number) => [request({ startMs, endMs, type: "Fetch" })]
    // Pending as the HTML was captured, ended during the snapshot: open at the read's end, and at the gate's cutoff.
    assert.isTrue(widestGateOpen(fetchAt(1150, 1225), 1250))
    assert.isTrue(widestGateOpen(fetchAt(1150, 1225), 1050))
    assert.isFalse(widestGateOpenThroughRead(fetchAt(1150, 1225), read, 200))
    // Pending as the read ended, ended at the decision.
    assert.isFalse(widestGateOpenThroughRead(fetchAt(1240, 1400), read, 200))
    // Started and ended during the read.
    assert.isFalse(widestGateOpenThroughRead(fetchAt(1210, 1220), read, 200))
    // Ended as the read started, or started once it had ended: not pending during it.
    assert.isTrue(widestGateOpenThroughRead(fetchAt(900, 1200), read, 200))
    assert.isTrue(widestGateOpenThroughRead(fetchAt(1251, 1300), read, 200))
    // What the widest gate does not count withholds nothing.
    assert.isTrue(widestGateOpenThroughRead([request({ startMs: 1150, endMs: 1225, type: "Image" })], read, 200))
    assert.isTrue(widestGateOpenThroughRead([request({ startMs: 1150, failed: "net::ERR_ABORTED" })], read, 200))
  })
})

const page = [
  "<!doctype html>\r\n<html><head><title>Field notes</title>\r\n",
  "<script type=\"application/json\">{\"note\": \"The river bends twice before it reaches the old mill\",",
  " \"path\": \"/notes/river\"}</script>\r\n",
  "<script src=\"https://jquery.elsewhere.example/jquery.min.js\" defer></script>\r\n",
  "</head><body><div id=\"app\"></div><main><h1>Field notes</h1>",
  "<p>The valley was quiet at dawn, and the path ran east along the river.</p></main>",
  "<noscript>Please enable JavaScr\u0131pt to see the map</noscript></body></html>"
].join("")

const documentMarkdown = [
  "# Field notes",
  "",
  "The valley was quiet at dawn, and the path ran east along the river.",
  "",
  "- [The map](https://www.orchard.example/map)",
  "",
  "## The page's other text",
  "",
  "Notes from the trail"
].join("\n")

const markMarkdown = [
  "# Field notes",
  "",
  "The valley was quiet at dawn, and the path ran east along the river.",
  "",
  "The river bends twice before it reaches the old mill, where the trail ends.",
  "",
  "| Day | Miles |"
].join("\n")

const records: ReadonlyArray<RequestRecord> = [
  request({ type: "Document", startMs: -300, endMs: 0, mimeType: "text/html" }),
  request({ type: "Script", startMs: -100, endMs: 400, sameSite: false }),
  request({ type: "Fetch", startMs: 300, endMs: 700, mimeType: "application/json", encodedBytes: 1200 }),
  request({ type: "Image", startMs: 650, sameSite: false }),
  request({ type: "Fetch", startMs: 1100, endMs: 1900, mimeType: "application/json", encodedBytes: 4000 })
]

describe("the inputs", () => {
  const document = documentInputs({
    body: { _tag: "Served", bytes: utf8.encode(page) },
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Cache-Control": "no-cache, private",
      Server: "nginx",
      "CF-RAY": "made-up",
      Link: "</a.css>; rel=preload, </b.js>; rel=preload"
    },
    completeness: { _tag: "Incomplete", reason: "tooShort" },
    markdown: documentMarkdown,
    lengths: { bodyLength: 120, unshown: 0, markdown: 120, kept: 20, length: 140 },
    records,
    bodyAfterFetchMs: 640
  })
  const at1000 = markInputs("1000", {
    t: 1050,
    started: 1001,
    html: page.replace("</main>", "<p>The river bends twice before it reaches the old mill.</p></main>"),
    markdown: markMarkdown,
    lengths: { kept: 0, length: 210 },
    previousRuns: document.context.runs,
    document: document.context,
    records
  })
  const at2000 = markInputs("2000", {
    t: 2010,
    started: 2001,
    html: page,
    markdown: markMarkdown,
    lengths: undefined,
    previousRuns: at1000.runs,
    document: document.context,
    records
  })

  it("computes every input the Engine's own score reads, by its name, and no other", () => {
    const shipped = Schema.decodeUnknownSync(Schema.fromJsonString(CompleteReadScore))(
      readFileSync(completeReadScoreFile, "utf8")
    )
    // A second look whose every probe and event is in by its moment.
    const metrics = Object.fromEntries(
      [
        "Nodes",
        "LayoutObjects",
        "LayoutCount",
        "RecalcStyleCount",
        "ScriptDuration",
        "TaskDuration",
        "JSHeapUsedSize",
        "Documents",
        "Frames",
        "JSEventListeners"
      ].map((name) => [name, 10])
    )
    const looked = secondLookInputs({
      ...look,
      probes: [100, 250, 500].map((moment) => {
        const probe = lookProbe(moment, moment + 2, 10, 10)
        return { ...probe, metrics: { ...probe.metrics, answer: metrics } }
      }),
      lifecycle: Object.fromEntries(
        ["DOMContentLoaded", "firstContentfulPaint", "load", "networkAlmostIdle"].map((name) => [
          name,
          { atMs: 50, receivedMs: 60 }
        ])
      )
    })
    const names = Object.keys({ ...document.inputs, ...at1000.inputs, ...at2000.inputs, ...looked })
    assert.deepStrictEqual(names.toSorted(), shipped.inputs.toSorted())
  })

  it("reads the document's markup as UTF-8 with its line breaks as line feeds, and its headers by lowercase name", () => {
    assert.deepInclude(document.inputs, {
      s_html_bytes: utf8.encode(page.replaceAll("\r\n", "\n")).length,
      s_doc_bytes: utf8.encode(page).length,
      s_external_scripts: 1,
      s_async_defer: 1,
      s_json_script_bytes: 88,
      s_empty_root: 1,
      s_fw_jquery: 1,
      s_fw_enable_js: 1,
      s_fw_next: 0,
      h_count: 5,
      h_max_age0: 1,
      h_no_store: 0,
      h_nginx: 1,
      h_cloudflare: 1,
      h_link_preload: 2,
      h_utf8: 1,
      h_decoded: 0,
      s_check_tooShort: 1,
      s_check_Complete: 0,
      s_bar_kept_share: 20 / 140,
      s_body_after_fetch_ms: 640
    })
  })

  it("counts the strings in a page's JSON as runs of words its read does not hold", () => {
    // The note's 10 words make 6 runs; the path starts as a path, and is no string the inputs read.
    assert.deepInclude(document.inputs, { s_json_runs: 6, s_json_absent_runs: 6, s_json_absent_share: 1, s_ld_runs: 0 })
  })

  it("reads the read's Markdown: its main content before the left-out text, its lines and its links", () => {
    const markdown = textAsRead(documentMarkdown)
    const main = markdown.slice(0, markdown.lastIndexOf("## The page's other text\n\n"))
    assert.deepInclude(document.inputs, {
      s_d_chars: lengthOf(markdown),
      s_d_main_chars: lengthOf(main),
      s_d_headings: 1,
      s_d_list_items: 1,
      s_d_links: 1,
      t_doc_lines: 3,
      t_doc_h1: 1,
      t_doc_items: 1,
      t_doc_link_lines: 1 / 3
    })
  })

  it("counts what is pending at the body end, whenever it started", () => {
    assert.deepInclude(document.inputs, {
      s_req_before: 2,
      s_req_before_script: 1,
      s_req0_pending: 1,
      s_req0_pending_script: 1,
      n_doc_script_other_pending: 1,
      n_doc_awaited: 1,
      c_doc_pending: 1,
      c_doc_since_start: 100
    })
  })

  it("sets a DOM read against the document's read and the read before", () => {
    assert.deepInclude(at1000.inputs, {
      m1000_t: 1050,
      m1000_started: 1001,
      m1000_bar_length: 210,
      k1000_same_heading: 1
    })
    assert.isAbove(at1000.inputs["m1000_new_vs_doc"]!, 0)
    assert.isAbove(at1000.inputs["m1000_lost_vs_prev"]!, 0)
    assert.deepInclude(at2000.inputs, { m2000_new_vs_prev: 0, m2000_lost_vs_prev: 0, m2000_bar_length: 0 })
  })

  it("counts the requests by the moment a DOM read ended", () => {
    assert.deepInclude(at1000.inputs, {
      m1000_req_n: 2,
      m1000_req_data: 1,
      m1000_req_json: 1,
      m1000_req_data_bytes: 1200,
      m1000_req_pending: 1,
      m1000_req_quiet: 400,
      n1000_tracker_pending: 1,
      n1000_data_same_ended500: 1,
      n1000_largest_same: 1200,
      n1000_largest_same_ago: 350,
      n1000_awaited: 1,
      n1000_quiet: 350,
      c1000_pending: 0,
      c1000_since_end: 350
    })
    assert.deepInclude(at2000.inputs, { n2000_largest_same: 4000, c2000_since_start: 910, c2000_since_end: 110 })
  })
})

/** The Markdown inputs of `markdown` as the document's read. */
const markdownInputs = (markdown: string) =>
  documentInputs({
    body: { _tag: "Served", bytes: new Uint8Array() },
    headers: undefined,
    completeness: undefined,
    markdown,
    lengths: undefined,
    records: [],
    bodyAfterFetchMs: 0
  }).inputs

// The links' two inputs as regular expressions read them, as the score's inputs were measured.
const linkExpression = /\[[^\]]*\]\([^)]*\)/g
const linkLineExpression = new RegExp(`^[${space}]*[-*]?[${space}]*\\[[^\\]]*\\]\\([^)]*\\)[${space}]*$`, "u")

describe("the Markdown's links", () => {
  it.prop(
    "are read as the regular expressions read them, on any Markdown",
    [
      Schema.Array(
        Schema.Literals(["[", "]", "(", ")", "[a](b)", " ", "\t", "\u3000", "-", "*", "a", "\n", "\u0130", "\u{1f600}"])
      ).check(Schema.isMaxLength(300))
    ],
    ([pieces]) => {
      const markdown = pieces.join("")
      const lines = markdown.split("\n").filter((line) => trim(line) !== "")
      let linkLength = 0
      for (const [link] of markdown.matchAll(linkExpression)) linkLength += lengthOf(link)
      const inputs = markdownInputs(markdown)
      assert.strictEqual(inputs["t_doc_link_density"], linkLength / Math.max(1, lengthOf(markdown)))
      assert.strictEqual(
        inputs["t_doc_link_lines"],
        lines.filter((line) => linkLineExpression.test(line)).length / Math.max(1, lines.length)
      )
    }
  )

  it("reads long runs of link starts and white space that make no link at once, as a code listing can hold", () => {
    // Read again from each `[` and each place in the white space, as the regular expressions read them, these lines
    // take over 15 seconds.
    const markdown = `[a](b)\n${" ".repeat(100_000)}x\n${"[a](".repeat(100_000)}`
    const inputs = markdownInputs(markdown)
    assert.strictEqual(inputs["t_doc_link_density"], 6 / lengthOf(markdown))
    assert.strictEqual(inputs["t_doc_link_lines"], 1 / 3)
  }, 5_000)
})

/** A probe at `moment` whose commands answered at `answeredMs`, with `nodes` nodes and a content `height`. */
const lookProbe = (moment: number, answeredMs: number, nodes: number, height: number): Probe => ({
  moment,
  metrics: {
    sentMs: moment,
    answeredMs,
    answer: { Nodes: nodes, LayoutObjects: nodes / 2, LayoutCount: 3, Timestamp: 7 + moment / 1000 }
  },
  layout: { sentMs: moment, answeredMs, answer: { width: 1280, height } }
})

/** A second look at a made-up page: 40 ms of lag, deciding at 620 ms, after a document of 20 KiB scored 0.5. */
const look = {
  records: [
    // The main document, ended at the body's end.
    request({ type: "Document", startMs: -300, endMs: 0 }),
    // A script from before the body's end, pending at 540 ms on the requests' clock; another ended at 520.
    request({ startMs: -100 }),
    request({ startMs: 10, endMs: 520 }),
    // A fetch that ends after 540 ms, so pending then; an image started after 540 ms, so neither started nor pending.
    request({ type: "Fetch", startMs: 200, endMs: 700 }),
    request({ type: "Image", startMs: 560 }),
    // A failed font, ended as its failure shows; a stylesheet pending; a media file pending, counted as an image.
    request({ type: "Font", startMs: 50, endMs: 300, failed: "net::ERR_FAILED" }),
    request({ type: "Stylesheet", startMs: -50 }),
    request({ type: "Media", startMs: 100 }),
    // An analytics script and an advertising image, pending, counted nowhere; a WebSocket, open, counted nowhere.
    request({ url: "https://www.google-analytics.com/analytics.js", sameSite: false, startMs: 20 }),
    request({ url: "https://ad.doubleclick.net/pixel.gif", sameSite: false, type: "Image", startMs: 30 }),
    request({ type: "WebSocket", startMs: 40 })
  ],
  requestsAheadMs: 40,
  probes: [
    lookProbe(100, 103, 400, 900),
    // Answered after the moment the look decides at: none of it is read.
    lookProbe(250, 700, 600, 1_500),
    lookProbe(500, 510, 1_000, 2_700)
  ],
  lifecycle: {
    DOMContentLoaded: { atMs: 80.5, receivedMs: 90 },
    // Received without the browser's clock, and after the moment the look decides at.
    firstContentfulPaint: { receivedMs: 300 },
    load: { atMs: 640, receivedMs: 650 }
  },
  decidedMs: 620,
  documentBytes: 20 * 1024,
  documentScore: 0.5,
  runs: { read: 150, document: 120 },
  characters: { read: 30_000, document: 24_000 }
}

describe("a second look's inputs", () => {
  it("reads the requests at 500 ms on their clock, the probes and events by its moment, and its HTML read", () => {
    assert.deepStrictEqual(secondLookInputs(look), {
      doc_score: 0.5,
      // Pending at 540 ms: the early script, the fetch, the stylesheet and the media file.
      r500_pending: 4,
      // Started after the body's end and by 540 ms: the later script, the fetch, the font and the media file.
      r500_started: 4,
      // Ended so: the later script and the failed font.
      r500_ended: 2,
      // A script and a fetch are pending, which the widest gate counts.
      r500_gate_widest: 0,
      r500_pending_script: 1,
      r500_pending_fetch: 1,
      r500_pending_stylesheet: 1,
      r500_pending_image: 1,
      r500_pending_font: 0,
      r500_pending_document: 0,
      g100_Nodes: 400,
      g100_LayoutObjects: 200,
      g100_LayoutCount: 3,
      l100_height: 900,
      l100_width: 1280,
      g500_Nodes: 1_000,
      g500_LayoutObjects: 500,
      g500_LayoutCount: 3,
      l500_height: 2_700,
      l500_width: 1280,
      g_nodes_growth: 2.5,
      l_height_growth: 3,
      g_nodes_per_kb: 50,
      e_DOMContentLoaded_in: 1,
      e_DOMContentLoaded_ms: 80.5,
      e_firstContentfulPaint_in: 1,
      e_load_in: 0,
      e_networkAlmostIdle_in: 0,
      h_runs: 1.25,
      h_html: 1.25
    })
  })

  it("leaves out a share whose denominator is 0, and gives only names the Engine's own second look reads", () => {
    const inputs = secondLookInputs({
      ...look,
      probes: [lookProbe(100, 103, 0, 0), lookProbe(500, 510, 1_000, 2_700)],
      documentBytes: 0,
      runs: { read: 150, document: 0 },
      characters: { read: 30_000, document: 0 }
    })
    for (const name of ["g_nodes_growth", "l_height_growth", "g_nodes_per_kb", "h_runs", "h_html"]) {
      assert.notProperty(inputs, name)
    }
    const shipped = Schema.decodeUnknownSync(Schema.fromJsonString(CompleteReadScore))(
      readFileSync(completeReadScoreFile, "utf8")
    )
    const lookInputs = new Set(shipped.inputs.slice(308))
    for (const name of Object.keys(secondLookInputs(look))) assert.isTrue(lookInputs.has(name), name)
  })

  it("sets the requests' clock against the look's by the browser's, none under 0, and none without either", () => {
    const log = new RequestLog()
    log.add(sent("doc", 7, "https://orchard.example/", "Document"))
    log.add(finished("doc", 7.25, 5000))
    // The browser timed the body's end at 7,250 ms, and the Engine had it at 7,312.34 ms on the browser's clock.
    assert.strictEqual(lookRequestsAheadMs(log, 7_312.34), 62.3)
    // The two clocks within their error, the body's end after the Engine had it: the least the lead can be.
    assert.strictEqual(lookRequestsAheadMs(log, 7_249), 0)
    // Without either, the requests cannot be read at the second look's moment.
    assert.isUndefined(lookRequestsAheadMs(log, undefined))
    assert.isUndefined(lookRequestsAheadMs(new RequestLog(), 7_312))
  })
})

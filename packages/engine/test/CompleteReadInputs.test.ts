// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Protocol } from "@xrio-ai/driver"
import { Schema } from "effect"
import {
  documentInputs,
  markInputs,
  type RequestEvent,
  RequestLog,
  type RequestRecord,
  safeGateOpen,
  widestGateOpen
} from "../src/CompleteReadInputs.ts"
import { bytesAsRead, caseless, lengthOf, readMarkup, textAsRead, trim, wordCountOf } from "../src/CompleteReadPage.ts"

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
})

// The names of the score's inputs, in its order.
const scoreInputs = [
  "c1000_pending c1000_since_end c1000_since_start c2000_pending c2000_since_end c2000_since_start",
  "c_doc_pending c_doc_since_start h_age h_akamai h_cloudflare h_count h_csp h_decoded h_fastly",
  "h_link_preload h_max_age0 h_netlify h_nginx h_no_store h_powered h_public h_utf8 h_vary_cookie",
  "h_vercel h_x_cache_hit k1000_doc_main_in_all k1000_doc_main_in_main k1000_main_in_doc_main",
  "k1000_main_ratio k1000_same_heading k2000_doc_main_in_all k2000_doc_main_in_main",
  "k2000_main_in_doc_main k2000_main_ratio k2000_same_heading m1000_bar_kept m1000_bar_length",
  "m1000_chars m1000_doc_in_mark m1000_growth_vs_doc m1000_growth_vs_prev m1000_html_chars",
  "m1000_html_over_doc m1000_lost_vs_prev m1000_mark_in_doc m1000_new_vs_doc m1000_new_vs_prev",
  "m1000_req_bytes m1000_req_data m1000_req_data_bytes m1000_req_data_quiet m1000_req_data_same",
  "m1000_req_doc m1000_req_img m1000_req_json m1000_req_n m1000_req_pending m1000_req_pending_data",
  "m1000_req_pending_script m1000_req_quiet m1000_req_script m1000_runs m1000_started m1000_t",
  "m2000_bar_kept m2000_bar_length m2000_chars m2000_doc_in_mark m2000_growth_vs_doc",
  "m2000_growth_vs_prev m2000_html_chars m2000_html_over_doc m2000_lost_vs_prev m2000_mark_in_doc",
  "m2000_new_vs_doc m2000_new_vs_prev m2000_req_bytes m2000_req_data m2000_req_data_bytes",
  "m2000_req_data_quiet m2000_req_data_same m2000_req_doc m2000_req_img m2000_req_json m2000_req_n",
  "m2000_req_pending m2000_req_pending_data m2000_req_pending_script m2000_req_quiet m2000_req_script",
  "m2000_runs m2000_started m2000_t n1000_awaited n1000_data_other_started500 n1000_data_same_bytes",
  "n1000_data_same_ended500 n1000_data_same_jsonhtml n1000_data_same_pending n1000_data_same_started500",
  "n1000_frame_pending n1000_frame_started500 n1000_image_ended500 n1000_image_pending",
  "n1000_image_started500 n1000_largest_same n1000_largest_same_ago n1000_other_ended500",
  "n1000_other_pending n1000_other_started500 n1000_quiet n1000_script_other_ended500",
  "n1000_script_other_pending n1000_script_other_started500 n1000_script_same_ended500",
  "n1000_script_same_pending n1000_script_same_started500 n1000_style_ended500 n1000_style_pending",
  "n1000_style_started500 n1000_tracker_ended500 n1000_tracker_pending n1000_tracker_started500",
  "n2000_awaited n2000_data_bytes n2000_data_other_ended500 n2000_data_other_pending",
  "n2000_data_other_started500 n2000_data_same_bytes n2000_data_same_jsonhtml n2000_data_same_pending",
  "n2000_frame_started500 n2000_image_ended500 n2000_image_pending n2000_image_started500",
  "n2000_largest_same n2000_largest_same_ago n2000_other_ended500 n2000_quiet",
  "n2000_script_other_ended500 n2000_script_other_started500 n2000_script_same_ended500",
  "n2000_script_same_pending n2000_script_same_started500 n2000_style_pending n2000_style_started500",
  "n2000_tracker_ended500 n2000_tracker_pending n2000_tracker_started500 n_doc_awaited",
  "n_doc_image_pending n_doc_script_other_pending n_doc_script_same_pending n_doc_style_pending",
  "n_doc_tracker_pending p1000_aria_busy p1000_empty p1000_empty_lists p1000_empty_root",
  "p1000_empty_share p1000_img p1000_img_data_src p1000_img_lazy p1000_img_nosrc p1000_lists",
  "p1000_skeleton p1000_tags p1000_text_chars p2000_aria_busy p2000_empty p2000_empty_lists",
  "p2000_empty_share p2000_img p2000_img_data_src p2000_img_lazy p2000_img_nosrc p2000_lists",
  "p2000_skeleton p2000_tags p2000_text_chars p_doc_aria_busy p_doc_empty p_doc_empty_lists",
  "p_doc_empty_root p_doc_empty_share p_doc_img p_doc_img_data_src p_doc_img_lazy p_doc_img_nosrc",
  "p_doc_lists p_doc_skeleton p_doc_tags p_doc_text_chars s_aria_busy s_article s_async_defer",
  "s_bar_bodyLength s_bar_kept s_bar_kept_share s_bar_length s_bar_markdown s_bar_unshown",
  "s_body_after_fetch_ms s_buttons s_check_Complete s_check_titleMissing s_check_tooShort s_d_chars",
  "s_d_headings s_d_links s_d_list_items s_d_main_chars s_d_other_chars s_d_over_text s_d_runs",
  "s_d_words s_data_src s_divs s_doc_bytes s_empty s_empty_root s_empty_share s_empty_with_id",
  "s_external_scripts s_forms s_fw_alpine s_fw_enable_js s_fw_jquery s_fw_next s_fw_nuxt",
  "s_fw_salesforce s_fw_wordpress s_headings s_html_bytes s_iframes s_images s_inline_script_bytes",
  "s_inline_scripts s_json_absent_over_d s_json_absent_runs s_json_absent_share s_json_runs",
  "s_json_script_bytes s_lazy_attr s_ld_absent_over_d s_ld_absent_runs s_ld_absent_share s_ld_runs",
  "s_ldjson_bytes s_links s_loading_tokens s_main s_module_scripts s_noscript_chars s_req0_pending",
  "s_req0_pending_script s_req_before s_req_before_data s_req_before_script s_script_share",
  "s_state_bytes s_state_next_data s_state_next_f s_state_over_text s_style_bytes s_tags s_templates",
  "s_text_chars s_text_share s_text_words t1000_h1 t1000_h2 t1000_h3 t1000_images t1000_items",
  "t1000_lines t1000_link_density t1000_link_lines t1000_long_paras t1000_main_share t1000_mean_line",
  "t1000_short_share t2000_h1 t2000_h2 t2000_h3 t2000_images t2000_items t2000_lines t2000_link_density",
  "t2000_link_lines t2000_long_paras t2000_main_share t2000_mean_line t2000_short_share t_doc_h1",
  "t_doc_h2 t_doc_h3 t_doc_images t_doc_items t_doc_lines t_doc_link_density t_doc_link_lines",
  "t_doc_long_paras t_doc_main_share t_doc_mean_line t_doc_short_share t_doc_table_rows"
].join(" ")
  .split(" ")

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

  it("computes every input the score reads, by its name, and no other", () => {
    const names = Object.keys({ ...document.inputs, ...at1000.inputs, ...at2000.inputs })
    assert.deepStrictEqual(names.toSorted(), scoreInputs.toSorted())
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

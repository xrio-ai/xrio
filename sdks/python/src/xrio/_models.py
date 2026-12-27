# SPDX-License-Identifier: MIT
"""The requests and results of the Engine's REST API, as Python models.

Each model's fields are the contract's, in snake_case, and each is sent and
read under the contract's own name in camelCase. A request leaves out every
field it is not given, so that the Engine applies its own default, the one
every interface of Xrio applies.

A request is checked strictly, and sends only what this version of the
contract has. A result is read openly, so that a newer Engine's answer still
reads: a field this package does not know is ignored, and where the contract
can grow by a value, a value it does not know is the wire's own text, an
error type it does not know is a general ``EngineError``, an event of a kind
it does not know is an ``UnknownEvent``, and a page of a status it does not
know an ``UnknownPage``. A value of a known kind that is malformed, such as a
number where a Verdict goes, still fails, as does a known value the contract
gives elsewhere and never there, such as ``auto`` as the Mode an attempt ran
in.
"""

from collections.abc import Callable, Iterable
from datetime import datetime
from typing import Annotated, Any, Literal, get_args

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Discriminator,
    Field,
    SerializerFunctionWrapHandler,
    Tag,
    model_serializer,
    model_validator,
    with_config,
)
from pydantic.alias_generators import to_camel
from pydantic_core import PydanticCustomError
from typing_extensions import Required, Self, TypedDict

Format = Literal["markdown", "html", "rawHtml", "text", "links", "metadata"]
"""A form of a page's content that a result can hold."""

Mode = Literal["auto", "http", "headless", "headed"]
"""How a page is fetched: ``auto`` picks one of the other three."""

ResolvedMode = Literal["http", "headless", "headed"]
"""The Mode a page was fetched in."""

Verdict = Literal["ok", "blocked", "challenge", "captcha", "empty", "error", "timeout"]
"""What the Engine read an attempt's page as."""

ResultWarning = Literal["frameOnly", "headingContentLeftOut", "smallShareOfPage"]
"""Something the Engine noticed about a page it read as ``ok`` that the Verdict does not say."""

PersonaOs = Literal["windows", "macos", "linux"]
"""An operating system a Session can present."""

ScreenshotArea = Literal["viewport", "page"]
"""What a Screenshot shows: the part of the page in the window, or the whole page."""

RetryAction = Literal["wait", "escalate", "new-session", "new-exit", "switch-source"]
"""One step the Retry Rules can take after an attempt whose Verdict is a block, or ``empty``."""

RetryActionWithoutWait = Literal["escalate", "new-session", "new-exit", "switch-source"]
"""One step the Retry Rules can take after an attempt that failed or got no answer, which a Fetch never waits on."""

ErrorType = Literal[
    "invalid_request",
    "unauthorized",
    "forbidden_target",
    "not_found",
    "rate_limited",
    "blocked",
    "navigation_failed",
    "timeout",
    "action_failed",
    "internal",
    "engine_outdated",
]
"""The type of an error the Engine answers with."""

ScreenshotMediaType = Literal["image/png"]
"""The media type of a Screenshot."""

EndedJobStatus = Literal["completed", "cancelled"]
"""How a job ended."""

WaitReason = Literal["storage"]
"""Why a Batch's or a Crawl's pages wait: for room in the Engine's storage."""

PendingStatus = Literal["queued", "running", "cancelled"]
"""Where a page of a Batch or of a Crawl that has not ended is."""

HealthStatus = Literal["ok"]
"""The Engine's health: running and taking requests."""

JobStatus = Literal["running", "completed", "cancelled"]
"""Where a job is: running until each of its pages has ended, then completed, or cancelled before that."""

JobKind = Literal["batch", "crawl"]
"""What a job does, which every answer about a job names: a Batch, or a Crawl."""

CrawlSkipReason = Literal["disallowed", "outOfScope", "excluded", "notIncluded", "tooLong", "redirected"]
"""Why a Crawl did not keep a page, or did not follow it where it led.

``disallowed``, by its origin's robots.txt; ``outOfScope``, it led outside the Crawl's ``scope``, as a redirect to
another Site of the page the Crawl starts from does, which ends the Crawl, and to crawl that Site, start a Crawl at the
page's ``redirected_to`` when it gives one; ``excluded``, by an ``exclude`` rule; ``notIncluded``, by no ``include``
rule; ``tooLong``, past the longest URL taken; ``redirected``, to a URL the Crawl takes, which is a page of its own.
"""

SearchPageVerdict = Literal["ok"]
"""The Verdict of a results page a Search answers from."""

SearchBackendName = Literal["bing", "duckduckgo"]
"""A Search Backend: a search engine whose results pages a Search can read."""

DiscoveryScope = Literal["site", "host", "path"]
"""How far a Map reaches from its start URL: every host of its registrable domain, its host and port, or its path."""

MapSources = Literal["sitemapsAndLinks", "sitemaps", "links"]
"""Where a Map looks for a Site's URLs: its sitemaps and its pages' links, its sitemaps alone, or the links alone."""

MapFoundBy = Literal["start", "redirect", "sitemap", "link"]
"""How a Map found a URL first: the start URL, where a page redirected, listed in a sitemap, or linked from a page."""

MapEnd = Literal["complete", "limit", "timeout"]
"""What ended a Map: nothing left to read that the rules take, its limit of URLs listed, or its time."""

CrawlWebhookEventType = Literal["crawlPageEnded", "crawlWaiting", "crawlResumed", "jobEnded"]
"""A kind of a Crawl's events, which its webhook may ask for."""


_OPEN_VALUE = "open_value"
"""The kind of a failure to read a value the contract can grow by."""

_FOUND_IN = "map_url_found_in"
"""The kind of a failure to read a Map's URL whose way of being found disagrees with where."""

_CRAWL_PAGE = "crawl_page"
"""The kind of a failure to read a Crawl's page whose fields disagree with its depth or with why it was skipped."""


def _read_open(refused: Iterable[str] = ()) -> BeforeValidator:
    """How a value the contract can grow by is read: as any text, but for one the contract gives elsewhere alone.

    A value that is not text fails saying so, where the known values' own check would name them as if no other text
    were taken.
    """
    not_here = frozenset(refused)

    def read(value: object) -> object:
        if not isinstance(value, str):
            message = "Input should be text, not {kind}"
            raise PydanticCustomError(_OPEN_VALUE, message, {"kind": type(value).__name__})
        if value in not_here:
            message = "'{value}' is a value the contract never gives here"
            raise PydanticCustomError(_OPEN_VALUE, message, {"value": value})
        return value

    return BeforeValidator(read)


_OPEN = _read_open()


def _given_not_null(value: object) -> object:
    """A field the contract may leave out but never writes as null: null given is refused, not read as left out.

    It runs only on a value the wire gives, so a field left out keeps its default.
    """
    if value is None:
        raise PydanticCustomError(_CRAWL_PAGE, "Expected a value, or the field left out, not null")
    return value


_NOT_NULL = BeforeValidator(_given_not_null)
"""For a field whose presence the contract's rule reads, so that null is not taken for its absence."""
_ATTEMPT_MODE = _read_open(set(get_args(Mode)) - set(get_args(ResolvedMode)))
"""A Mode an attempt ran or starts in: never ``auto``, which picks one of the others."""


_LARGEST_WHOLE = 2**53 - 1
"""The largest integer a JSON reader keeps whole, which bounds the contract's counts and sequences."""

_LAST_SEQUENCE = _LARGEST_WHOLE
"""The largest event sequence a follower can send back, as the contract's ``Last-Event-ID`` takes it."""


class _Request(BaseModel):
    """A part of a request: a field it does not take, or a value not of its type, is refused as it is made.

    A field left ``None`` is not sent.
    """

    # Strict, so that a value is sent as it was given or not at all: "false" is not taken for false.
    model_config = ConfigDict(alias_generator=to_camel, validate_by_name=True, extra="forbid", strict=True, frozen=True)

    @model_serializer(mode="wrap")
    def _without_none(self, write: SerializerFunctionWrapHandler) -> dict[str, Any]:
        # Left out rather than sent as null, which some of the contract's fields do not take.
        written: dict[str, Any] = write(self)
        return {name: value for name, value in written.items() if value is not None}


class _Result(BaseModel):
    """A model the client reads: a field it does not know is ignored, and one it knows must be of its type.

    The client reads one from the wire by the contract's names alone (``_client._read``), so that a field under
    another name, as ``request_id``, is no field of it; made in code, as for ``error_from``, it takes its own names.
    """

    # Strict, so that a value not of its type, as "false" for a boolean, is refused rather than read as another.
    model_config = ConfigDict(alias_generator=to_camel, validate_by_name=True, extra="ignore", strict=True, frozen=True)


# Requests.


class PersonaRequest(_Request):
    """What a request asks its Session to present."""

    os: PersonaOs | None = None
    """The operating system.

    Without one, a Session presents the machine's own system, except in Xrio Browser on Linux, where it presents
    Windows if the machine fits a Windows device of the browser's Persona library, and Linux if it fits only a Linux
    one. A system the request names is never swapped for another: where the Session cannot present it, the request
    fails.
    """


class ScreenshotRequest(_Request):
    """An image of the page as rendered, beside its Formats."""

    area: ScreenshotArea | None = None
    """``viewport``, the default, for the part of the window that shows the page, or ``page`` for the whole page."""


class SelectorCondition(_Request):
    """Wait for an element that a CSS selector matches in the page's document."""

    type: Literal["selector"] = "selector"
    """The condition's kind."""
    selector: str
    """The CSS selector."""
    visible: bool | None = None
    """Whether the element must also be rendered, with a box of some size; not by default."""


class TextCondition(_Request):
    """Wait for a text, as written, within the text of the page's own document, not its frames'."""

    type: Literal["text"] = "text"
    """The condition's kind."""
    text: str
    """The text."""


class NetworkQuietCondition(_Request):
    """Wait until none of the requests of the page's main document is in flight for half a second."""

    type: Literal["networkQuiet"] = "networkQuiet"
    """The condition's kind."""


class TimeCondition(_Request):
    """Wait a number of milliseconds more."""

    type: Literal["time"] = "time"
    """The condition's kind."""
    ms: int
    """How long, from 1 to 300,000 milliseconds."""


WaitCondition = Annotated[
    SelectorCondition | TextCondition | NetworkQuietCondition | TimeCondition,
    Field(discriminator="type"),
]
"""A condition that says when a page is ready to read, beyond the default wait."""

FrameSelector = str | list[str]
"""The frame an element is in: a selector of it, or a list of selectors, outermost first, for nested frames."""


class ClickAction(_Request):
    """A click with the left mouse button on an element, scrolled into view first."""

    type: Literal["click"] = "click"
    """The action's kind."""
    selector: str
    """A CSS selector of the element: the first that it matches."""
    frame: FrameSelector | None = None
    """The frame the element is in, when it is in one."""


class TypeAction(_Request):
    """A click on an element, then a text typed on the US keyboard layout."""

    type: Literal["type"] = "type"
    """The action's kind."""
    selector: str
    """A CSS selector of the element: the first that it matches."""
    frame: FrameSelector | None = None
    """The frame the element is in, when it is in one."""
    text: str
    """The text to type; a line break presses Enter, and a tab presses Tab."""


class ScrollAction(_Request):
    """The mouse wheel, turned right and down, over an element or over the viewport's center."""

    type: Literal["scroll"] = "scroll"
    """The action's kind."""
    x: int | None = None
    """How many pixels right, negative for left: 0 by default."""
    y: int | None = None
    """How many pixels down, negative for up: 0 by default."""
    selector: str | None = None
    """A CSS selector of the element to scroll over, scrolled into view first."""
    frame: FrameSelector | None = None
    """The frame the element is in, when it is in one."""


class WaitAction(_Request):
    """A wait until a condition holds, checked from this action on."""

    type: Literal["wait"] = "wait"
    """The action's kind."""
    for_: WaitCondition = Field(alias="for")
    """The condition: ``for`` in the contract, a word Python keeps for itself."""


class ScriptAction(_Request):
    """JavaScript of the caller's, run as the body of an async function in a world of its own beside the page's."""

    type: Literal["script"] = "script"
    """The action's kind."""
    code: str
    """The script; what it returns is the result's ``scripts``."""


Action = Annotated[
    ClickAction | TypeAction | ScrollAction | WaitAction | ScriptAction,
    Field(discriminator="type"),
]
"""One step on the page before it is read: input, a wait, or a script."""


class RetryRules(_Request):
    """What to do when an attempt's Verdict is not ``ok``: for each Verdict, the steps to take, in order."""

    max_attempts: int | None = None
    """The most attempts a Fetch makes, the first included, up to 10: 4 by default."""
    wait_ms: int | None = None
    """How long a ``wait`` lasts when a step after it can still run, and a wait on an empty page at most, in
    milliseconds: 15,000 by default. A wait on a CAPTCHA drawn over the page lasts ``drawn_captcha_wait_ms`` instead, or
    is not taken once such a wait has expired in the fetch. No wait waits past the page's time, though a read a wait
    other than on an empty page has begun by then can take until the request's own time runs out."""
    drawn_captcha_wait_ms: int | None = None
    """How long a ``wait`` on a page that draws a CAPTCHA over itself lasts when a step after it can still run, in
    milliseconds: 8,000 by default, since Xrio never solves a CAPTCHA, leaving the rest of the page's time for a new
    Session. Every other wait a step can follow lasts ``wait_ms``. A wait on a block that no step can follow, such as
    a refusal with ``max_attempts`` 1, waits until the page's time runs out for the page to go on to another, and
    ends earlier only when the Engine sees the block clear, whichever of the two applies. 15,000 gives the wait of
    ``wait_ms``' default; a request that sets ``wait_ms`` sets this to the same value to keep that wait on a drawn
    CAPTCHA too. It applies to the first drawn CAPTCHA of a fetch, and to each after one whose wait cleared, ending on
    a page no longer judged a block: once a wait on a drawn CAPTCHA has expired, a later Session that draws one is
    judged ``captcha`` at once, with no wait, and the next step follows, or the fetch ends as ``captcha`` when none can
    run. No setting changes this: a larger value lengthens only the waits taken until one expires, and does not bring
    back a wait after that."""
    challenge: list[RetryAction] | None = None
    """The steps after a check page still running: ``wait``, ``escalate``, ``new-session`` by default."""
    blocked: list[RetryAction] | None = None
    """The steps after a refusal: ``wait``, ``new-session``, ``escalate``, ``switch-source`` by default."""
    captcha: list[RetryAction] | None = None
    """The steps after a CAPTCHA, which Xrio never solves: ``wait``, ``new-session``, ``escalate`` by default. A
    CAPTCHA drawn over the page is not waited on once such a wait has expired in the fetch."""
    empty: list[RetryAction] | None = None
    """The steps after a page with no content: ``escalate``, ``wait``, ``new-session`` by default."""
    error: list[RetryActionWithoutWait] | None = None
    """The steps after a page that could not be loaded, or one served as a success that says only that it failed. Left
    out, the Engine takes ``new-exit``, then ``escalate`` from ``http`` alone: a fetch in ``auto`` whose page fails in
    ``http`` on a new exit, or at once where Sessions go Direct, moves to ``headless``, and a page in a browser mode
    takes new exits alone. Steps given are followed in every mode as they are ordered."""
    timeout: list[RetryActionWithoutWait] | None = None
    """The steps after a page that did not answer in time: ``new-exit`` by default."""


class CrawlWebhook(_Request):
    """Where a Crawl's events are posted as they happen, signed as the Standard Webhooks specification signs one.

    A delivery not taken is tried again, then given up; a receiver may be sent an event more than once, and tells a
    repeat by its ``webhook-id``, the same at each try. Neither its ``repr`` nor the text of an error made as it is
    checked quotes its secret; such an error's ``errors()`` and ``json()`` still hold the input it was given.
    """

    # An error of pydantic's quotes the input it was given, the secret among it, unless told not to.
    model_config = ConfigDict(hide_input_in_errors=True)

    url: str
    """Where each delivery is posted: ``https``, or plain ``http`` only to a destination the Engine's own list of
    webhook destinations opens."""
    events: list[CrawlWebhookEventType] | None = None
    """The kinds of the Crawl's events to send, each once; every kind when none is named."""
    secret: Annotated[str, Field(repr=False)]
    """The secret each delivery is signed with: ``whsec_`` and 24 to 64 bytes in padded base64, made from a source of
    random bytes for cryptography. The Engine keeps it with the Crawl until the Crawl is removed, and gives it in no
    answer."""


_REQUEST_CONFIG = ConfigDict(alias_generator=to_camel, validate_by_name=True, extra="forbid", strict=True)


@with_config(_REQUEST_CONFIG)
class PageOptions(TypedDict, total=False):
    """The options of a Fetch that apply to each page, whatever the operation: each left out is the Engine's default."""

    formats: list[Format]
    """The Formats of each page to return: ``["markdown"]`` by default."""
    mode: Mode
    """How each page is fetched: ``auto`` by default."""
    http_in_auto: bool
    """Whether ``auto`` may read a page in ``http`` Mode, as the server sent it; not by default."""
    country: str
    """Where the Exit IP should be, as a two-letter country code; timezone and language follow it."""
    persona: PersonaRequest
    """What the Session presents."""
    referer: str | None
    """The page the Fetch arrives from: Google's results by default, in Xrio Browser; ``None`` for no page."""
    full_page: bool
    """Markdown and text of the whole page instead of its main content; not by default."""
    timeout_ms: int
    """How long the request may take, in milliseconds, from 1,000 to 290,000: 60,000 by default."""
    wait_for: WaitCondition
    """When the page is ready to read, beyond the default wait."""
    actions: list[Action]
    """Input to send to the page, and scripts to run in it, before it is read."""
    humanize: bool
    """Whether input goes at a person's pace; it does by default."""
    max_age_ms: int
    """The oldest cached result to take instead of a live Fetch, in milliseconds: 0, the default, takes none."""
    retry_rules: RetryRules
    """What to do when an attempt's Verdict is not ``ok``; each rule left out is the Engine's default."""
    blocked_page: bool
    """Whether a page the site refused comes with its error, in its Formats, never in ``data``; it does by default."""


@with_config(_REQUEST_CONFIG)
class FetchOptions(PageOptions, total=False):
    """The options of a Fetch of one URL or of several: each page's, and a Screenshot, which a Batch does not take."""

    screenshot: ScreenshotRequest
    """An image of each page as rendered, beside its Formats."""


@with_config(_REQUEST_CONFIG)
class FetchRequest(FetchOptions, total=False):
    """A Fetch of one URL, as the client sends it."""

    url: Required[str]
    """The page's URL, ``http`` or ``https``."""


@with_config(_REQUEST_CONFIG)
class FetchUrlsRequest(FetchOptions, total=False):
    """A Fetch of up to 10 URLs, each with the same options, answered within the request, as the client sends it."""

    urls: Required[list[str]]
    """The pages' URLs, ``http`` or ``https``."""


@with_config(_REQUEST_CONFIG)
class SearchOptions(TypedDict, total=False):
    """The options of a Search: each left out is the Engine's default."""

    limit: int
    """How many results to return, from 1 to 50; fewer when the search has fewer.

    Without it, the first results page's results, at most 10.
    """
    country: str
    """The country to search from, as a two-letter country code: where the Exit IP is, and whose results to ask for."""
    language: str
    """The language to ask for results in, such as ``en`` or ``pt-BR``; without one, the backend's own."""
    backend: SearchBackendName
    """The Search Backend to search with, and no other.

    Without one, the one the Engine's settings name, and no other, or else the Engine's own, in which case a Search its
    site refuses, whose results page cannot be read or, fetched once more, is not taken as an answer to the query, as
    one with too few results for a first page or with results about something else, or whose results page the site's
    limits, as a refusal's Retry-After or the Engine's own interval between its requests, hold past the time it has
    left, is tried once more on another backend; where that other backend's first results page is read without a
    browser, it is also asked for beside the first, but for a query whose results page on the first shows a part only a
    browser's page holds, and in full, whatever the query, once half the Search's time has passed without an answer; the
    first backend to answer with results about the query answers, or else one with results about something else; before
    half that time, the other answers while the first still loads only with as many results as the Search wants; once,
    of the Searches that name none, start on the first and end while it is not held, the other has answered two in a row
    with results, in time, the first having ended without an answer the Searcher takes about the query, but for an end
    on a page the site's limits held past the time left that the site had not refused first, or not having ended yet
    once its page read without a browser had been asked of its site, such Searches start on the other for ten minutes,
    the first then asked beside it as the other is asked beside the first otherwise, but for a query whose first results
    page either backend reads only in a browser, and one that ends there without results, but for an error of the
    Engine's own, is tried once more on the first while it has time left.
    """
    timeout_ms: int
    """How long the Search may take, in milliseconds, from 1,000 to 290,000: 60,000 by default."""


@with_config(_REQUEST_CONFIG)
class SearchRequest(SearchOptions, total=False):
    """A Search, as the client sends it."""

    query: Required[str]
    """What to search for, up to 512 characters, with something other than white space."""


@with_config(_REQUEST_CONFIG)
class DiscoveryOptions(TypedDict, total=False):
    """The rules a Map and a Crawl each find a Site's URLs by, the contract's one definition of them.

    Each left out is the Engine's default.
    """

    include: list[str]
    """Path patterns, as robots.txt writes them, at least one of which a URL's path and query must match; up to 50."""
    exclude: list[str]
    """Path patterns, as ``include`` writes them, none of which a URL's path and query may match; up to 50."""
    max_depth: int
    """The most links from the start URL to a URL taken, from 0: with 0, none but the start URL and where it
    redirects. Without it, no limit of depth."""
    scope: DiscoveryScope
    """How far from the start URL: ``site`` by default, every host of its registrable domain; ``host``; or ``path``."""
    ignore_robots_txt: bool
    """Whether to take URLs their origin's robots.txt disallows: ``False`` by default; politeness holds either way."""


@with_config(_REQUEST_CONFIG)
class MapOptions(DiscoveryOptions, total=False):
    """The options of a Map: its discovery's rules and its own; each left out is the Engine's default."""

    sources: MapSources
    """Where to look for URLs: ``sitemapsAndLinks`` by default, both; ``sitemaps``, loading no page; or ``links``."""
    limit: int
    """The most URLs to return, from 1 to 10,000: 1,000 by default; the Map ends once it has listed that many."""
    timeout_ms: int
    """How long the Map may take, in milliseconds, from 1,000 to 290,000: 60,000 by default."""


@with_config(_REQUEST_CONFIG)
class MapRequest(MapOptions, total=False):
    """A Map, as the client sends it."""

    url: Required[str]
    """The URL to start from, ``http`` or ``https``, which sets the Site the Map keeps to."""


@with_config(_REQUEST_CONFIG)
class CrawlOptions(PageOptions, DiscoveryOptions, total=False):
    """The options of a Crawl: its rules, its limit, and each page's options; each left out is the Engine's default."""

    limit: int
    """The most pages to take, the start URL's among them, from 1 to 10,000: 100 by default."""
    webhook: CrawlWebhook
    """Where the Crawl's events are posted as they happen, signed."""


@with_config(_REQUEST_CONFIG)
class CrawlRequest(CrawlOptions, total=False):
    """A Crawl of a Site, fetched as a job, as the client sends it."""

    url: Required[str]
    """The URL to start from, ``http`` or ``https``, which sets the Site the Crawl keeps to and is its first page.

    A redirect to another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that
    page: skipped, ``outOfScope``, its target never requested and given in ``redirected_to``; but ``outOfScope`` with no
    ``redirected_to`` for a target of a scheme other than ``http`` or ``https`` or with a user name or password, and
    otherwise skipped ``tooLong``, with no ``redirected_to``, for a target past the longest URL taken. As any page, it
    ends ``failed`` instead when its result would pass the bytes the job keeps. To crawl that other Site, start a Crawl
    at the page's ``redirected_to`` when it gives one.
    """


@with_config(_REQUEST_CONFIG)
class BatchRequest(PageOptions, total=False):
    """A Batch of up to 10,000 URLs, each with the same options, fetched as a job, as the client sends it."""

    urls: Required[list[str]]
    """The pages' URLs, ``http`` or ``https``."""


# Results.


class RequestMeta(_Result):
    """How a request was answered, where nothing was fetched: its id alone."""

    request_id: str
    """The request's id, which the Engine's logs and traces carry."""


class PageMetadata(_Result):
    """Facts about a page taken from its markup, or for a PDF, from what the PDF says of itself."""

    title: str | None = None
    """Its title."""
    description: str | None = None
    """Its description."""
    language: str | None = None
    """Its language."""
    canonical_url: str | None = None
    """The URL it names as its canonical one."""


class ScriptResult(_Result):
    """What one of the request's ``script`` actions returned."""

    index: int
    """The action's place in the request's ``actions``, from 0."""
    value: Any = None
    """Its value, as ``JSON.stringify`` writes it; ``None`` also when that writes nothing, as for ``undefined``."""


class Screenshot(_Result):
    """An image of the page as rendered."""

    media_type: Annotated[ScreenshotMediaType | str, _OPEN]
    """The image's media type."""
    data: str
    """The image, in base64."""
    width: int
    """Its width, in pixels."""
    height: int
    """Its height, in pixels."""


class FetchData(_Result):
    """A page's content, in the Formats the request asked for."""

    url: str
    """The URL of the page that was finally loaded, after redirects."""
    markdown: str | None = None
    """The page's main content, or all of it with ``full_page``, as Markdown."""
    html: str | None = None
    """The whole page, without what it never shows (scripts, styles, comments), its URLs absolute."""
    raw_html: str | None = None
    """The page's HTML before any cleaning: in a browser Mode, the document as the browser built it."""
    text: str | None = None
    """The page's main content, or all of it with ``full_page``, as plain text."""
    links: list[str] | None = None
    """The URLs the page links to."""
    metadata: PageMetadata | None = None
    """Facts about the page taken from its markup."""
    scripts: list[ScriptResult] | None = None
    """What each of the request's scripts returned."""
    screenshot: Screenshot | None = None
    """The image of the page the request asked for."""


class MetaSession(_Result):
    """The Session a Fetch ran in."""

    id: str
    """The Session's id."""
    os: Annotated[PersonaOs | str, _OPEN]
    """The operating system it presented."""
    exit_country: str | None = None
    """Where its Exit IP was, as a two-letter country code, when it went through a proxy."""


class Timings(_Result):
    """How long a Fetch took."""

    total: float
    """The whole Fetch, in milliseconds."""


class Cost(_Result):
    """What a Fetch cost."""

    bytes: int
    """The bytes it took over the network."""
    browser_ms: int
    """The time its browser pages were open, in milliseconds."""
    price: float | None = None
    """What it cost in money, when the Engine knows."""


class Meta(_Result):
    """How a page was fetched, and what it cost."""

    request_id: str
    """The request's id, which the Engine's logs and traces carry."""
    status: int
    """The HTTP status of the last attempt's response."""
    verdict: Annotated[Verdict | str, _OPEN]
    """What the Engine read the last attempt's page as."""
    mode: Annotated[ResolvedMode | str, _ATTEMPT_MODE]
    """The Mode of the last attempt."""
    session: MetaSession
    """The Session of the last attempt."""
    cached: bool
    """Whether the result came from the cache."""
    age_ms: int | None = None
    """How old a cached result is, in milliseconds."""
    attempts: int
    """Every attempt the Fetch made, the first included."""
    timings_ms: Timings
    """How long it took."""
    cost: Cost
    """What it cost."""
    warnings: list[Annotated[ResultWarning | str, _OPEN]] | None = None
    """What the Engine noticed about the page that its ``ok`` does not say.

    ``frameOnly``: the page showed little but its header, menus, side panels and footer, as an app not yet drawn, an
    empty search, an error or a sign-in page does; fetch it again with a wait for what you expect.

    ``headingContentLeftOut``: the main content given holds under half of the words the page shows under its own
    heading, as when only one block of a listing, a thread or an article was taken, though about three such pages in
    ten are whole; content in an ``<aside>`` is read as the page's frame and not counted, unless it holds the ``<h1>``
    that names the page. Fetch it again with
    ``full_page`` for the rest.

    ``smallShareOfPage``: the main content given holds under 30% of the words the page shows outside its frame,
    whatever its heading, as when a listing's page gave prose beside its items and not the items, though a short article
    on a long page is flagged too; the frame is its header, menus and footer where they hold no heading, article or main
    region, and its side panels unless one holds the heading that names the page. Fetch it again with ``full_page`` for
    the rest.
    """


class FailureMeta(_Result):
    """How a Fetch that failed after one of its attempts began ran, and what it cost."""

    mode: Annotated[ResolvedMode | str, _ATTEMPT_MODE]
    """The Mode of the last attempt."""
    session: MetaSession | None = None
    """The Session of the last attempt, when one opened."""
    attempts: int
    """Every attempt the Fetch made, the first included."""
    timings_ms: Timings
    """How long it took."""
    cost: Cost
    """What it cost."""


class ErrorReport(_Result):
    """An error, as every interface of Xrio reports it."""

    type: Annotated[ErrorType | str, _OPEN]
    """The error's type."""
    message: str
    """What went wrong."""
    retryable: bool
    """Whether the same request may succeed if sent again."""
    request_id: str | None = None
    """The id of the request that ended with it."""
    details: dict[str, Any] | None = None
    """The error's other fields, by its type, such as a ``blocked`` error's ``verdict``."""


class ErrorBody(_Result):
    """An error as the answer to a request, with how the Fetch that ended with it ran when one of its attempts began."""

    error: ErrorReport
    """The error."""
    meta: FailureMeta | None = None
    """How the Fetch ran, and what it cost, when one of its attempts began."""


class FetchResponse(_Result):
    """The answer to a Fetch of one URL."""

    data: FetchData
    """The page's content."""
    meta: Meta
    """How it was fetched, and what it cost."""


class Sitelink(_Result):
    """A link a result shows under its own: a page of the same site the search engine picked out."""

    title: str
    """The link's text."""
    url: str
    """Where the link leads, unwrapped from the search engine's redirect."""


class SearchResult(_Result):
    """One result a results page lists, as a person sees it there: an organic result, never an advertisement."""

    position: int
    """The result's place among the Search's results, from 1."""
    url: str
    """The page the result leads to, unwrapped from the search engine's redirect."""
    title: str
    """The result's title."""
    displayed_url: str | None = None
    """The URL or the breadcrumb the results page shows for the result, which can differ from ``url``."""
    site_name: str | None = None
    """The name of the site, when the results page shows one."""
    snippet: str | None = None
    """The text the results page shows from or about the page."""
    date: str | None = None
    """The date the results page shows for the result, as it shows it."""
    sitelinks: list[Sitelink] | None = None
    """The links of the same site the results page shows under the result."""


class SearchData(_Result):
    """What a Search found: its results, and what the results page showed beside them, as text."""

    results: list[SearchResult]
    """The results, in the order the results pages list them; none when the search found none."""
    corrected_query: str | None = None
    """The query the results are for, when the search engine's first results page said it shows results for a
    corrected spelling of the query asked, as it does for a typing slip. The results then begin with that page's, and
    any later page's follow. When the Search set that page aside for holding fewer results than it wants, they begin
    with those of the page a browser built in its place, which were judged against that spelling whether or not the
    browser's page names it too. It is the spelling the page names, in Unicode's NFKC form, which writes a full-width
    letter as its plain one, with each word the page did not correct written as the query wrote it, in that form, or
    all in lowercase when the query was written with no lowercase letter. It never names a different query: where a
    page names one, not a spelling of the one asked, this is ``None``. ``None`` too when the results are for the query
    as asked."""
    answer_box: str | None = None
    """The answer the first results page shows above the results, when it shows one."""
    people_also_ask: list[str]
    """The questions the results page lists as ones people also ask."""
    related_searches: list[str]
    """The searches the results page lists as related."""


class SearchPageMeta(_Result):
    """How one results page was read."""

    status: int
    """The HTTP status of the last attempt's response."""
    verdict: Annotated[SearchPageVerdict | str, _read_open(set(get_args(Verdict)) - set(get_args(SearchPageVerdict)))]
    """What the Engine read the page as: ``ok``, as any page a Search answers from is."""
    mode: Annotated[ResolvedMode | str, _ATTEMPT_MODE]
    """The Mode of the last attempt."""
    session: MetaSession
    """The Session of the last attempt."""
    attempts: int
    """Every attempt the page took, the first included."""


class SearchMeta(_Result):
    """How a Search's results were obtained, and what they cost."""

    request_id: str
    """The request's id, which the Engine's logs and traces carry."""
    backend: Annotated[SearchBackendName | str, _OPEN]
    """The Search Backend that answered."""
    pages: list[SearchPageMeta]
    """How each results page was read, in the order the Search read them."""
    timings_ms: Timings
    """How long the Search took."""
    cost: Cost
    """What it cost.

    The attempts of every results page's request are counted, but for a request stopped as another backend answered
    or as a page read first answered in its place.
    """


class SearchResponse(_Result):
    """The answer to a Search."""

    data: SearchData
    """The results, and what the results page showed beside them."""
    meta: SearchMeta
    """How the results were obtained."""


class MapUrl(_Result):
    """One URL a Map found, with what it knows of it without loading it.

    Found a way the contract knows, it gives where exactly when it is not the start URL, as the contract holds it;
    found a way a newer Engine has, it is read with or without where.
    """

    url: str
    """The URL, once however the Site spells it."""
    found_by: Annotated[MapFoundBy | str, _OPEN]
    """How the Map found it first."""
    found_in: str | None = None
    """Where the Map found it first: the URL that redirected to it, or the sitemap or page that lists it."""
    last_modified: str | None = None
    """When the page last changed, as a sitemap that lists it says, in the W3C Datetime form it writes."""

    @model_validator(mode="after")
    def _found_in_when_not_the_start(self) -> Self:
        known = self.found_by in get_args(MapFoundBy)
        if known and (self.found_by == "start") != (self.found_in is None):
            message = "A URL found as {found_by} gives where it was found exactly when it is not the start URL"
            raise PydanticCustomError(_FOUND_IN, message, {"found_by": self.found_by})
        return self


class MapData(_Result):
    """What a Map found: the URLs, and what ended it."""

    urls: list[MapUrl]
    """The URLs, each once, in the order the Engine gives them; none when the Map found none."""
    ended: Annotated[MapEnd | str, _OPEN]
    """What ended the Map; one its limit ended can give fewer URLs, as when a robots.txt read again unlisted some."""


class MapMeta(_Result):
    """How a Map's URLs were obtained, and what they cost."""

    request_id: str
    """The request's id, which the Engine's logs and traces carry."""
    sitemaps: int
    """How many sitemaps the Map read, sitemap indexes among them."""
    pages: int
    """How many pages the Map loaded to read their links."""
    timings_ms: Timings
    """How long the Map took."""
    cost: Cost
    """What it cost: every read that ended before the Map answered, a Fetch a refused redirect ended among them."""


class MapResponse(_Result):
    """The answer to a Map."""

    data: MapData
    """The URLs, and what ended the Map."""
    meta: MapMeta
    """How the URLs were obtained."""


class SucceededPage(_Result):
    """A page of several that was fetched."""

    url: str
    """The URL the request named."""
    status: Literal["succeeded"]
    """The page's outcome."""
    data: FetchData
    """The page's content."""
    meta: Meta
    """How it was fetched, and what it cost."""


class FailedPage(_Result):
    """A page of several that ended with an error."""

    url: str
    """The URL the request named."""
    status: Literal["failed"]
    """The page's outcome."""
    error: ErrorReport
    """The error it ended with."""
    meta: FailureMeta | None = None
    """How its Fetch ran, and what it cost, when one of its attempts began."""


class _Unknown(_Result):
    """What a newer Engine wrote of a kind this package does not know, with all it held.

    It is written back as the Engine wrote it, so that a dump of it reads back as it was.
    """

    payload: dict[str, Any]
    """The whole of it, as the Engine wrote it, under the contract's names."""

    @model_validator(mode="before")
    @classmethod
    def _with_payload(cls, value: Any) -> Any:  # noqa: ANN401 (whatever the wire holds)
        # The whole of it, even one that has a field of its own named payload, which it then holds.
        return {**value, "payload": dict(value)} if isinstance(value, dict) else value

    @model_serializer(mode="plain")
    def _as_written(self) -> dict[str, Any]:
        return dict(self.payload)


class UnknownPage(_Unknown):
    """A page in a status this package does not know, as from a newer Engine: of several, of a Batch, or of a Crawl."""

    url: str
    """The URL the request named."""
    status: str
    """The page's status, as the Engine names it."""


def _open_kind(
    field: str, *members: type[BaseModel], unknown: type[BaseModel], refused: Iterable[str] = ()
) -> Callable[[Any], str]:
    """A union's discriminator that reads ``field``, whose values each of ``members`` names in its own ``Literal``.

    Each member is tagged by its class's name. A text value no member names selects ``unknown``, the union's member
    for what this package does not know, so that the rest of the answer stands; a value that is not text does too,
    and fails there as text, its own check, rather than here. A value in ``refused``, which the contract gives
    elsewhere and never in this union, selects no member, and fails.
    """
    tags = {value: member.__name__ for member in members for value in get_args(member.model_fields[field].annotation)}
    not_here = frozenset(refused)

    def kind(value: Any) -> str:  # noqa: ANN401 (whatever the wire holds)
        given = value.get(field) if isinstance(value, dict) else getattr(value, field, None)
        if not isinstance(given, str):
            return unknown.__name__
        if given in not_here:
            return given
        return tags.get(given, unknown.__name__)

    return kind


EndedPage = Annotated[
    Annotated[SucceededPage, Tag("SucceededPage")]
    | Annotated[FailedPage, Tag("FailedPage")]
    | Annotated[UnknownPage, Tag("UnknownPage")],
    Discriminator(
        _open_kind("status", SucceededPage, FailedPage, unknown=UnknownPage, refused=get_args(PendingStatus)),
        custom_error_type="ended_page",
        custom_error_message="A page that has not ended, where an ended page goes",
    ),
]
"""A page of several, once it has ended: with its content, or with its error, or an ``UnknownPage`` for a status
this package does not know."""


class FetchUrlsData(_Result):
    """Each page of a Fetch of several URLs, in the request's order."""

    pages: list[EndedPage]
    """The pages."""


class FetchUrlsResponse(_Result):
    """The answer to a Fetch of several URLs."""

    data: FetchUrlsData
    """Each page's content or error."""
    meta: RequestMeta
    """How the request was answered."""


class BatchPageCounts(_Result):
    """How many of a Batch's pages are where."""

    total: int
    """Every page."""
    queued: int
    """The pages waiting to start."""
    running: int
    """The pages being fetched."""
    succeeded: int
    """The pages fetched."""
    failed: int
    """The pages that ended with an error."""
    cancelled: int
    """The pages cancelled before they ended."""


class Batch(_Result):
    """A Batch, as it stands."""

    kind: Literal["batch"]
    """The job's kind: a Batch."""
    id: str
    """The Batch's id."""
    status: Annotated[JobStatus | str, _OPEN]
    """Where it is."""
    submitted_at: datetime
    """When it was submitted."""
    ended_at: datetime | None = None
    """When it ended, once it has."""
    expires_at: datetime | None = None
    """When the Engine removes it, with its results, once it has ended."""
    pages: BatchPageCounts
    """How many of its pages are where."""


class BatchResponse(_Result):
    """The answer to a Batch's submission: the Batch as it was queued."""

    data: Batch
    """The Batch."""
    meta: RequestMeta
    """How the request was answered."""


class UnknownJob(_Unknown):
    """A job of a kind this package does not know, as from a newer Engine."""

    kind: str
    """The job's kind, as the Engine names it."""
    id: str
    """The job's id."""


class CrawlPageCounts(_Result):
    """How many of a Crawl's pages are where."""

    total: int
    """Every page: its start URL's, and each it added."""
    queued: int
    """The pages waiting to start."""
    running: int
    """The pages being fetched."""
    succeeded: int
    """The pages fetched."""
    failed: int
    """The pages that ended with an error."""
    skipped: int
    """The pages it did not keep: those that redirected, and those robots.txt or its rules refused where they led."""
    cancelled: int
    """The pages cancelled before they ended."""


class CrawlWebhookProgress(_Result):
    """Where the deliveries to a Crawl's webhook are."""

    settled_through: int
    """The number of the Crawl's last event whose delivery was taken or given up, or that is of a kind the webhook did
    not ask for; 0 before any."""
    given_up: int
    """How many deliveries were given up, each after its last try failed, and never sent again."""
    pending: bool
    """Whether a delivery is still to be sent."""


class Crawl(_Result):
    """A Crawl, as it stands."""

    kind: Literal["crawl"]
    """The job's kind: a Crawl."""
    id: str
    """The Crawl's id."""
    status: Annotated[JobStatus | str, _OPEN]
    """Where it is."""
    submitted_at: datetime
    """When it was submitted."""
    ended_at: datetime | None = None
    """When it ended, once it has."""
    expires_at: datetime | None = None
    """When the Engine removes it, with its results, once it has ended."""
    limit: Annotated[int, Field(ge=1)]
    """The most pages it takes, as its request gave it: at least 1, and at most what the Engine takes, which is its to
    bound."""
    pages: CrawlPageCounts
    """How many of its pages are where."""
    dropped: int
    """How many URLs its pages link to that its rules took and it did not add, as past its limit."""
    webhook: CrawlWebhookProgress | None = None
    """Where the deliveries to its webhook are, for a Crawl submitted with one, until its removal begins."""


class CrawlResponse(_Result):
    """The answer to a Crawl's submission: the Crawl as it was queued, its start URL's page alone."""

    data: Crawl
    """The Crawl."""
    meta: RequestMeta
    """How the request was answered."""


Job = Annotated[
    Annotated[Batch, Tag("Batch")] | Annotated[Crawl, Tag("Crawl")] | Annotated[UnknownJob, Tag("UnknownJob")],
    Discriminator(_open_kind("kind", Batch, Crawl, unknown=UnknownJob)),
]
"""A job, of any kind: a Batch, a Crawl, or an ``UnknownJob`` for a kind this package does not know."""


class JobResponse(_Result):
    """The answer to a read of a job, or to its cancel: the job, of its kind, as it then stands."""

    data: Job
    """The job."""
    meta: RequestMeta
    """How the request was answered."""


class CrawlLinks(_Result):
    """What a Crawl did with the links of a page it fetched, or with the URL a page redirected to."""

    found: int
    """How many URLs the page links to, each once."""
    added: int
    """How many of them the Crawl added as pages of its own."""
    dropped: int
    """How many of them the rules took that the Crawl did not add, as past its limit."""


class _CrawlPage(_Result):
    """What every page of a Crawl has: its URL, as a page found, at a depth past 0, holds it without its fragment."""

    url: str
    """The page's URL: the start URL as the request gave it, at depth 0, or the URL found, without its fragment."""
    depth: Annotated[int, Field(ge=0)]
    """How many links from the start URL the page was found, 0 for the start URL."""

    @model_validator(mode="after")
    def _found_without_fragment(self) -> Self:
        if self.depth > 0 and "#" in self.url:
            raise PydanticCustomError(_CRAWL_PAGE, "Expected a page found without its URL's fragment")
        return self


class CrawlPendingPage(_CrawlPage):
    """A page of a Crawl that has not ended: waiting for its turn, being fetched, or cancelled before it ended."""

    status: PendingStatus
    """Where the page is."""


class CrawlSucceededPage(_CrawlPage):
    """A page of a Crawl that was fetched, with what the Crawl did with its links."""

    status: Literal["succeeded"]
    """The page's outcome."""
    data: FetchData
    """The page's content."""
    meta: Meta
    """How it was fetched, and what it cost."""
    links: CrawlLinks
    """What the Crawl did with the page's links."""


class CrawlFailedPage(_CrawlPage):
    """A page of a Crawl that ended with an error."""

    status: Literal["failed"]
    """The page's outcome."""
    error: ErrorReport
    """The error it ended with."""
    meta: FailureMeta | None = None
    """How its Fetch ran, and what it cost, when one of its attempts began."""
    links: CrawlLinks | None = None
    """What the Crawl did with its links, when it read them before the page failed."""


class CrawlSkippedPage(_CrawlPage):
    """A page of a Crawl it did not keep, and why: its content is not kept, and no page is added from its links.

    A reason this package knows keeps the contract's rule of which fields come with it: ``links`` exactly for
    ``redirected``; no ``redirected_to`` for ``tooLong``; and one for every reason but ``tooLong``, ``disallowed`` and
    ``outOfScope``. One it does not know, as from a newer Engine, is read with them given or left out. Neither field is
    ever null, whatever the reason.
    """

    status: Literal["skipped"]
    """The page's outcome."""
    reason: Annotated[CrawlSkipReason | str, _OPEN]
    """Why the Crawl did not keep it."""
    redirected_to: Annotated[str | None, _NOT_NULL] = None
    """Where the page led, without its fragment: a redirect's target, never requested from this page, or where a
    navigation the page started itself ended."""
    links: Annotated[CrawlLinks | None, _NOT_NULL] = None
    """For a page that redirected alone: what the Crawl did with the URL it redirected to."""
    meta: FailureMeta | None = None
    """How the page's Fetch ran until the Crawl stopped it, and what it cost, once one of its attempts began."""

    @model_validator(mode="after")
    def _fields_for_reason(self) -> Self:
        if self.redirected_to is not None and "#" in self.redirected_to:
            raise PydanticCustomError(_CRAWL_PAGE, "Expected where the page led without its fragment")
        if self.reason not in get_args(CrawlSkipReason):
            return self
        if (self.links is not None) != (self.reason == "redirected"):
            message = "Expected what the Crawl did with the target for a page that redirected, and for no other"
            raise PydanticCustomError(_CRAWL_PAGE, message)
        given = self.redirected_to is not None
        if self.reason == "tooLong" and given:
            raise PydanticCustomError(_CRAWL_PAGE, "Expected no URL where it led past the longest URL taken")
        if self.reason not in {"tooLong", "disallowed", "outOfScope"} and not given:
            raise PydanticCustomError(_CRAWL_PAGE, "Expected the URL the page led to")
        return self


CrawlEndedPage = Annotated[
    Annotated[CrawlSucceededPage, Tag("CrawlSucceededPage")]
    | Annotated[CrawlFailedPage, Tag("CrawlFailedPage")]
    | Annotated[CrawlSkippedPage, Tag("CrawlSkippedPage")]
    | Annotated[UnknownPage, Tag("UnknownPage")],
    Discriminator(
        _open_kind(
            "status",
            CrawlSucceededPage,
            CrawlFailedPage,
            CrawlSkippedPage,
            unknown=UnknownPage,
            refused=get_args(PendingStatus),
        ),
        custom_error_type="ended_page",
        custom_error_message="A page that has not ended, where an ended page goes",
    ),
]
"""A page of a Crawl, once it has ended: fetched, failed or skipped, or an ``UnknownPage`` for a status this package
does not know."""

CrawlPage = Annotated[
    Annotated[CrawlPendingPage, Tag("CrawlPendingPage")]
    | Annotated[CrawlSucceededPage, Tag("CrawlSucceededPage")]
    | Annotated[CrawlFailedPage, Tag("CrawlFailedPage")]
    | Annotated[CrawlSkippedPage, Tag("CrawlSkippedPage")]
    | Annotated[UnknownPage, Tag("UnknownPage")],
    Discriminator(
        _open_kind(
            "status", CrawlPendingPage, CrawlSucceededPage, CrawlFailedPage, CrawlSkippedPage, unknown=UnknownPage
        )
    ),
]
"""One page of a Crawl, as it stood when it was read: not ended, fetched, failed or skipped, or an ``UnknownPage``
for a status this package does not know."""


class PendingPage(_Result):
    """A page of a Batch that has not ended: waiting for its turn, being fetched, or cancelled before it ended."""

    url: str
    """The URL the request named."""
    status: PendingStatus
    """Where the page is."""


BatchPage = Annotated[
    Annotated[PendingPage, Tag("PendingPage")]
    | Annotated[SucceededPage, Tag("SucceededPage")]
    | Annotated[FailedPage, Tag("FailedPage")]
    | Annotated[UnknownPage, Tag("UnknownPage")],
    Discriminator(_open_kind("status", PendingPage, SucceededPage, FailedPage, unknown=UnknownPage)),
]
"""One page of a Batch, as it stood when it was read: not ended, or ended with its content or with its error, or an
``UnknownPage`` for a status this package does not know."""


class BatchPart(_Result):
    """A part of a Batch's pages, in the order of its URLs, and the cursor to the part after it."""

    kind: Literal["batch"]
    """The job's kind: a Batch."""
    pages: Annotated[list[BatchPage], Field(min_length=1)]
    """Up to ten pages, fewer when they are large, and always at least one."""
    next: Annotated[str, Field(min_length=1)] | None = None
    """The cursor to the part after this one, while pages follow it, to give back unchanged.

    Text whose form is the Engine's alone: any but the empty, which names no part.
    """


class UnknownPart(_Unknown):
    """A part of the pages of a job of a kind this package does not know, as from a newer Engine.

    Its pages and its cursor are read as a Batch's are, so that a caller goes on through its parts; the whole of it,
    each page's own fields among it, is its ``payload``.
    """

    kind: str
    """The job's kind, as the Engine names it."""
    pages: Annotated[list[BatchPage], Field(min_length=1)]
    """Its pages, each read by what its status says."""
    next: Annotated[str, Field(min_length=1)] | None = None
    """The cursor to the part after this one, while pages follow it, to give back unchanged."""


class CrawlPart(_Result):
    """A part of a Crawl's pages, in the order it added them, from its start URL's, and the cursor to the next part.

    A Crawl that is still running may add pages after its last part's, which a later read gives.
    """

    kind: Literal["crawl"]
    """The job's kind: a Crawl."""
    pages: Annotated[list[CrawlPage], Field(min_length=1)]
    """Up to ten pages, fewer when they are large, and always at least one."""
    next: Annotated[str, Field(min_length=1)] | None = None
    """The cursor to the part after this one, while pages follow it, to give back unchanged."""


JobPart = Annotated[
    Annotated[BatchPart, Tag("BatchPart")]
    | Annotated[CrawlPart, Tag("CrawlPart")]
    | Annotated[UnknownPart, Tag("UnknownPart")],
    Discriminator(_open_kind("kind", BatchPart, CrawlPart, unknown=UnknownPart)),
]
"""A part of a job's pages: a Batch's, a Crawl's, or an ``UnknownPart`` for a kind this package does not know."""


class JobPartResponse(_Result):
    """The answer to a read of a part of a job's pages."""

    data: JobPart
    """The part."""
    meta: RequestMeta
    """How the request was answered."""


class PageEndedEvent(_Result):
    """One of a Batch's pages has ended."""

    type: Literal["pageEnded"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    position: int
    """The page's place among the request's URLs, from 0."""
    page: EndedPage
    """The page, with its content or its error, or an ``UnknownPage`` for a status this package does not know."""


class BatchEndedEvent(_Result):
    """The Batch has ended: the last of its events."""

    type: Literal["batchEnded"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    status: Annotated[EndedJobStatus | str, _read_open(set(get_args(JobStatus)) - set(get_args(EndedJobStatus)))]
    """How it ended."""


class BatchWaitingEvent(_Result):
    """The Batch's pages wait, as for room in the Engine's storage."""

    type: Literal["batchWaiting"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    reason: Annotated[WaitReason | str, _OPEN]
    """Why they wait."""


class BatchResumedEvent(_Result):
    """The Batch's pages go on after a wait."""

    type: Literal["batchResumed"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Batch's events, from 1: the id to follow on from."""


class JobEndedEvent(_Result):
    """A job of any kind but a Batch has ended: the last of its events. A Batch ends with ``batchEnded``."""

    type: Literal["jobEnded"]
    """The event's kind."""
    kind: str
    """The job's kind, one other than ``batch``: a Batch ends with ``batchEnded``."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the job's events, from 1: the id to follow on from."""
    status: Annotated[EndedJobStatus | str, _read_open(set(get_args(JobStatus)) - set(get_args(EndedJobStatus)))]
    """How it ended."""


class CrawlPageEndedEvent(_Result):
    """One of a Crawl's pages has ended: fetched, failed or skipped."""

    type: Literal["crawlPageEnded"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Crawl's events, from 1: the id to follow on from."""
    position: int
    """The page's place among the Crawl's pages, from 0 for its start URL's."""
    page: CrawlEndedPage
    """The page, with its result, its error or why it was skipped, or an ``UnknownPage`` for a status this package
    does not know."""


class CrawlWaitingEvent(_Result):
    """The Crawl's pages wait, as for room in the Engine's storage."""

    type: Literal["crawlWaiting"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Crawl's events, from 1: the id to follow on from."""
    reason: Annotated[WaitReason | str, _OPEN]
    """Why they wait."""


class CrawlResumedEvent(_Result):
    """The Crawl's pages go on after a wait."""

    type: Literal["crawlResumed"]
    """The event's kind."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the Crawl's events, from 1: the id to follow on from."""


class UnknownEvent(_Unknown):
    """A step of a job's progress of a kind this package does not know, as from a newer Engine."""

    type: str
    """The event's kind, as the Engine names it."""
    sequence: Annotated[int, Field(ge=0, le=_LAST_SEQUENCE)]
    """The event's place among the job's events, from 1: the id to follow on from."""


JobEvent = Annotated[
    Annotated[PageEndedEvent, Tag("PageEndedEvent")]
    | Annotated[BatchEndedEvent, Tag("BatchEndedEvent")]
    | Annotated[BatchWaitingEvent, Tag("BatchWaitingEvent")]
    | Annotated[BatchResumedEvent, Tag("BatchResumedEvent")]
    | Annotated[CrawlPageEndedEvent, Tag("CrawlPageEndedEvent")]
    | Annotated[CrawlWaitingEvent, Tag("CrawlWaitingEvent")]
    | Annotated[CrawlResumedEvent, Tag("CrawlResumedEvent")]
    | Annotated[JobEndedEvent, Tag("JobEndedEvent")]
    | Annotated[UnknownEvent, Tag("UnknownEvent")],
    Discriminator(
        _open_kind(
            "type",
            PageEndedEvent,
            BatchEndedEvent,
            BatchWaitingEvent,
            BatchResumedEvent,
            CrawlPageEndedEvent,
            CrawlWaitingEvent,
            CrawlResumedEvent,
            JobEndedEvent,
            unknown=UnknownEvent,
        )
    ),
]
"""One step of a job's progress: a Batch's, a Crawl's, the ``jobEnded`` of a job of any kind but a Batch, or an
``UnknownEvent`` for a kind this package does not know."""


class JobEventResponse(_Result):
    """One step of a job's progress, of any kind, as its events carry it."""

    data: JobEvent
    """The event."""
    meta: RequestMeta
    """How the request that follows the job was answered."""


class Health(_Result):
    """The Engine's health."""

    status: Annotated[HealthStatus | str, _OPEN]
    """``ok`` while it is running and takes requests."""


class HealthResponse(_Result):
    """The answer to the health request."""

    data: Health
    """The Engine's health."""
    meta: RequestMeta
    """How the request was answered."""


SITE_BYTES = 253
"""The most bytes a Site's name may hold, as a DNS name may, the most any host that can be fetched has."""


_SITE_NAME = "site_name"
"""The kind of a failure to read a Site's name within the contract's bounds."""


def is_site_length(name: str) -> bool:
    """Whether ``name`` is as long as a Site may be: not empty, and at most ``SITE_BYTES`` bytes.

    Its bytes are counted as the contract counts them, in UTF-8, a lone surrogate as the three bytes of the character
    that stands for it.
    """
    return bool(name) and len(name.encode(errors="surrogatepass")) <= SITE_BYTES


def _site(name: str) -> str:
    """A Site's name, held to the contract's bounds (``is_site_length``)."""
    if not is_site_length(name):
        message = "Expected a Site of 1 to {most} bytes"
        raise PydanticCustomError(_SITE_NAME, message, {"most": SITE_BYTES})
    return name


_Site = Annotated[str, AfterValidator(_site)]
_Count = Annotated[int, Field(ge=0, le=_LARGEST_WHOLE)]
"""A count, as the contract bounds one: from 0 to the largest integer a JSON reader keeps whole."""
_Ms = Annotated[float, Field(ge=0, allow_inf_nan=False)]
"""A time in milliseconds, as the contract bounds one: finite, and from 0."""


class PlaybookModeRecord(_Result):
    """How a Site's latest attempts in one Mode ended, as its Playbook keeps them."""

    attempts: _Count
    """How many attempts the Playbook keeps in the Mode: its latest, up to as many as the Engine keeps of one Mode."""
    succeeded: _Count
    """How many of them succeeded: their Verdict ``ok``, and in ``http``, a page that showed enough of its text.

    An ``http`` attempt of a page the Engine reads without such a count, as a PDF, plain text or JSON, or one kept
    before the Engine counted, counts by its Verdict alone.
    """
    success_rate: Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
    """``succeeded`` as a share of ``attempts``, from 0 to 1."""


class PlaybookModes(_Result):
    """How a Site's attempts in each Mode ended: a Mode it has no attempts in is ``None``.

    A Mode a newer Engine keeps a record of is left out, as every field this package does not know is.
    """

    http: PlaybookModeRecord | None = None
    """How its attempts in ``http`` ended."""
    headless: PlaybookModeRecord | None = None
    """How its attempts in ``headless`` ended."""
    headed: PlaybookModeRecord | None = None
    """How its attempts in ``headed`` ended."""


class PlaybookChecks(_Result):
    """How long a Site's checks took to clear, over the attempts its Playbook keeps that met one."""

    cleared: _Count
    """How many of the attempts met a check that then cleared, as one in the browser does once it passes."""
    median_ms: _Ms
    """The middle of their times, from the check's Verdict to the page that replaced it, or the mean of the two middle
    ones, in milliseconds."""
    longest_ms: _Ms
    """The longest of their times, in milliseconds."""


class Playbook(_Result):
    """What the Engine has learned works for a Site, from its own attempts there, which ``auto`` reads.

    It holds how the Site's attempts in each Mode ended, and how long its checks took to clear. It is kept on the
    machine that learned it and sent nowhere but to the Engine's own clients, and a Site with no attempt for a while
    is forgotten. A Site the Engine has no attempts at has a Playbook all the same, with no Modes.
    """

    site: _Site
    """The Site, as the Engine writes it."""
    pinned_mode: Annotated[ResolvedMode | str, _ATTEMPT_MODE] | None = None
    """The Mode the Engine's settings pin the Site's attempts to start in, if they pin one; a reset keeps it."""
    modes: PlaybookModes
    """How its attempts in each Mode ended."""
    checks: PlaybookChecks | None = None
    """How long its checks took to clear, when one did."""


class PlaybookResponse(_Result):
    """The answer to a read of a Site's Playbook."""

    data: Playbook
    """The Site's Playbook."""
    meta: RequestMeta
    """How the request was answered."""


class PlaybookReset(_Result):
    """What a reset of a Site's Playbook did: the Site, and how many of its attempts the Engine forgot.

    0 when there was nothing to forget, which is no error: the Site ends with no attempts either way. Beside another
    Engine that holds the database's write lock at that moment, an attempt recorded just before the reset can land
    after it, so the Site may then hold that one attempt.
    """

    site: _Site
    """The Site, as the Engine writes it."""
    forgotten: _Count
    """How many of its attempts the Engine forgot: 0 when there were none."""


class PlaybookResetResponse(_Result):
    """The answer to a reset of a Site's Playbook."""

    data: PlaybookReset
    """What the reset did."""
    meta: RequestMeta
    """How the request was answered."""

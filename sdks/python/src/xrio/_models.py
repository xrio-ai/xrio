# SPDX-License-Identifier: MIT
"""The requests and results of the Engine's REST API, as Python models.

Each model's fields are the contract's, in snake_case, and each is sent and
read under the contract's own name in camelCase. A request leaves out every
field it is not given, so that the Engine applies its own default, the one
every interface of Xrio applies. A result keeps the fields this package knows
and ignores any other, as from a newer Engine.
"""

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, SerializerFunctionWrapHandler, model_serializer, with_config
from pydantic.alias_generators import to_camel
from typing_extensions import Required, TypedDict

Format = Literal["markdown", "html", "rawHtml", "text", "links", "metadata"]
"""A form of a page's content that a result can hold."""

Mode = Literal["auto", "http", "headless", "headed"]
"""How a page is fetched: ``auto`` picks one of the other three."""

ResolvedMode = Literal["http", "headless", "headed"]
"""The Mode a page was fetched in."""

Verdict = Literal["ok", "blocked", "challenge", "captcha", "empty", "error", "timeout"]
"""What the Engine read an attempt's page as."""

PersonaOs = Literal["windows", "macos", "linux"]
"""An operating system a Session can present."""

ScreenshotArea = Literal["viewport", "page"]
"""What a Screenshot shows: the part of the page in the window, or the whole page."""

RetryAction = Literal["wait", "escalate", "new-session", "new-exit", "switch-source"]
"""One step the Retry Rules can take after an attempt whose Verdict is a block."""

RetryActionWithoutWait = Literal["escalate", "new-session", "new-exit", "switch-source"]
"""One step the Retry Rules can take after an attempt whose Verdict is no block, which a Fetch never waits on."""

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
    "extraction_failed",
    "internal",
]
"""The type of an error the Engine answers with."""

JobStatus = Literal["running", "completed", "cancelled"]
"""Where a job is: running until each of its pages has ended, then completed, or cancelled before that."""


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
    """The operating system; without one, Windows on Linux in Xrio Browser, and otherwise the machine's own."""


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
    """Wait for a text, as written, within the page's text."""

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
    """How long a ``wait`` lasts when a step after it can still run, in milliseconds: 15,000 by default."""
    challenge: list[RetryAction] | None = None
    """The steps after a check page still running: ``wait``, ``escalate``, ``new-session`` by default."""
    blocked: list[RetryAction] | None = None
    """The steps after a refusal: ``wait``, ``new-session``, ``escalate``, ``switch-source`` by default."""
    captcha: list[RetryAction] | None = None
    """The steps after a CAPTCHA, which Xrio never solves: ``wait``, ``new-session``, ``escalate`` by default."""
    empty: list[RetryActionWithoutWait] | None = None
    """The steps after a page with no content: ``escalate`` by default."""
    error: list[RetryActionWithoutWait] | None = None
    """The steps after a page that could not be loaded: ``new-exit`` by default."""
    timeout: list[RetryActionWithoutWait] | None = None
    """The steps after a page that did not answer in time: ``new-exit`` by default."""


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
    """How long the request may take, in milliseconds, from 1,000 to 300,000: 60,000 by default."""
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
    """Whether a page the site refused comes with its error, in the request's Formats; not by default."""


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

    media_type: Literal["image/png"]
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
    os: PersonaOs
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
    llm_tokens: int
    """The tokens of a language model it used."""
    price: float | None = None
    """What it cost in money, when the Engine knows."""


class Meta(_Result):
    """How a page was fetched, and what it cost."""

    request_id: str
    """The request's id, which the Engine's logs and traces carry."""
    status: int
    """The HTTP status of the last attempt's response."""
    verdict: Verdict
    """What the Engine read the last attempt's page as."""
    mode: ResolvedMode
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


class FailureMeta(_Result):
    """How a Fetch that failed after one of its attempts began ran, and what it cost."""

    mode: ResolvedMode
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

    type: ErrorType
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


EndedPage = Annotated[SucceededPage | FailedPage, Field(discriminator="status")]
"""A page of several, once it has ended: with its content, or with its error."""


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

    id: str
    """The Batch's id."""
    status: JobStatus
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
    """The answer to a request about a Batch: the Batch as it then stands."""

    data: Batch
    """The Batch."""
    meta: RequestMeta
    """How the request was answered."""


class PendingPage(_Result):
    """A page of a Batch that has not ended: waiting for its turn, being fetched, or cancelled before it ended."""

    url: str
    """The URL the request named."""
    status: Literal["queued", "running", "cancelled"]
    """Where the page is."""


BatchPage = Annotated[PendingPage | SucceededPage | FailedPage, Field(discriminator="status")]
"""One page of a Batch, as it stood when it was read: not ended, or ended with its content or with its error."""


class BatchPart(_Result):
    """A part of a Batch's pages, in the order of its URLs, and the cursor to the part after it."""

    pages: Annotated[list[BatchPage], Field(min_length=1)]
    """Up to ten pages, fewer when they are large, and always at least one."""
    next: str | None = None
    """The cursor to the part after this one, while pages follow it, to give back unchanged."""


class BatchPartResponse(_Result):
    """The answer to a read of a part of a Batch's pages."""

    data: BatchPart
    """The part."""
    meta: RequestMeta
    """How the request was answered."""


class PageEndedEvent(_Result):
    """One of a Batch's pages has ended."""

    type: Literal["pageEnded"]
    """The event's kind."""
    sequence: int
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    position: int
    """The page's place among the request's URLs, from 0."""
    page: EndedPage
    """The page, with its content or its error."""


class BatchEndedEvent(_Result):
    """The Batch has ended: the last of its events."""

    type: Literal["batchEnded"]
    """The event's kind."""
    sequence: int
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    status: Literal["completed", "cancelled"]
    """How it ended."""


class BatchWaitingEvent(_Result):
    """The Batch's pages wait, as for room in the Engine's storage."""

    type: Literal["batchWaiting"]
    """The event's kind."""
    sequence: int
    """The event's place among the Batch's events, from 1: the id to follow on from."""
    reason: Literal["storage"]
    """Why they wait."""


class BatchResumedEvent(_Result):
    """The Batch's pages go on after a wait."""

    type: Literal["batchResumed"]
    """The event's kind."""
    sequence: int
    """The event's place among the Batch's events, from 1: the id to follow on from."""


BatchEvent = Annotated[
    PageEndedEvent | BatchEndedEvent | BatchWaitingEvent | BatchResumedEvent,
    Field(discriminator="type"),
]
"""One step of a Batch's progress."""


class BatchEventResponse(_Result):
    """One step of a Batch's progress, as its events carry it."""

    data: BatchEvent
    """The event."""
    meta: RequestMeta
    """How the request that follows the Batch was answered."""


class Health(_Result):
    """The Engine's health."""

    status: Literal["ok"]
    """It is running and takes requests."""


class HealthResponse(_Result):
    """The answer to the health request."""

    data: Health
    """The Engine's health."""
    meta: RequestMeta
    """How the request was answered."""

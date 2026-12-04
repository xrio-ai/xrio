# SPDX-License-Identifier: MIT
"""The errors a client raises: one class for each type of error the Engine answers with, and the client's own."""

from typing import Any, ClassVar

from xrio._models import ErrorReport, ErrorType, FailureMeta


class XrioError(Exception):
    """The base of every error this package defines.

    A caller's own mistakes that the client sees are raised before anything is
    sent, most as Python's errors: a request's option the operation does not
    take, or a URL or an option not of its type, is pydantic's
    ``ValidationError``; a ``base_url`` that is no http or https URL naming a
    host, whose port is not between 1 and 65535, or that holds a user name, a
    password, a query or a fragment, a given key outside the one form of an
    Engine's key, a job's id or a Site no request can name, or an empty
    cursor, is a ``ValueError``; and URLs given as one string or as neither a
    list nor a tuple, or a key, a job's id, a Site, a cursor or an ``after``
    not of its type, is a ``TypeError``, ``None`` being taken for each that
    takes it. A key left out for an Engine off loopback is this package's
    ``KeyFileError``. One the client does not check, as an ``after`` below 0,
    is the Engine's to refuse, as its ``InvalidRequestError``. Each method's
    docstring names its own, and each client's says that an error of httpx or
    Python's standard library that this package does not raise as its own
    passes through as it is.
    """


class EngineError(XrioError):
    """An error the Engine answered with, in the contract's shape.

    Each type of error has a class of its own, named for it, so that a caller
    catches the ones it handles, such as ``BlockedError``. An error of a type
    this package does not know, as from a newer Engine, is an ``EngineError``
    itself, with the wire's ``type`` and its other fields.
    """

    kind: ClassVar[ErrorType | None] = None
    """The type a subclass is for; ``None`` here, where an error of a type this package does not know arrives."""

    def __init__(
        self,
        report: ErrorReport,
        *,
        status: int | None = None,
        meta: FailureMeta | None = None,
    ) -> None:
        """Makes the error from the Engine's report of it.

        Args:
            report: The error, as the Engine reported it.
            status: The HTTP status of the response that carried it, when one did.
            meta: How the Fetch that ended with it ran, when one of its attempts began.
        """
        super().__init__(report.message)
        self.type: str = report.type
        """The error's type, as the Engine wrote it: one of ``ErrorType``, or one a newer Engine has."""
        self.message: str = report.message
        """What went wrong."""
        self.retryable: bool = report.retryable
        """Whether the same request may succeed if sent again."""
        self.request_id: str | None = report.request_id
        """The id of the request that ended with it, which the Engine's logs and traces carry."""
        self.details: dict[str, Any] = dict(report.details or {})
        """The error's other fields, by its type, such as a ``blocked`` error's ``verdict``."""
        self.status: int | None = status
        """The HTTP status of the response that carried it; ``None`` for one a job's events carried."""
        self.meta: FailureMeta | None = meta
        """How the Fetch that ended with it ran, and what it cost, when one of its attempts began."""
        self._report = report

    def __reduce__(self) -> tuple[object, ...]:
        """How to make the error again, as ``pickle`` does to give a worker process's error to another."""
        return (_remade, (type(self), self._report, self.status, self.meta))


class InvalidRequestError(EngineError):
    """The request is malformed or asks for something unsupported, or its page is one Xrio cannot read."""

    kind = "invalid_request"


class UnauthorizedError(EngineError):
    """The API key is missing or wrong."""

    kind = "unauthorized"


class ForbiddenTargetError(EngineError):
    """The target is not allowed, such as a private network address."""

    kind = "forbidden_target"


class NotFoundError(EngineError):
    """A resource Xrio owns, such as a job, does not exist."""

    kind = "not_found"


class RateLimitedError(EngineError):
    """Xrio's own limits were exceeded; retry later."""

    kind = "rate_limited"


class BlockedError(EngineError):
    """The site refused the page, and the Retry Rules had nothing left to take."""

    kind = "blocked"


class NavigationFailedError(EngineError):
    """The page could not be loaded: DNS, TLS, connection or proxy failure, or its renderer crashed."""

    kind = "navigation_failed"


class RequestTimeoutError(EngineError):
    """The request did not finish within its time limit: the contract's ``timeout``.

    Named apart from Python's own ``TimeoutError``, which a caller may catch beside it.
    """

    kind = "timeout"


class ActionFailedError(EngineError):
    """One of the request's actions could not be carried out on the page."""

    kind = "action_failed"


class InternalError(EngineError):
    """An unexpected failure inside the Engine."""

    kind = "internal"


class EngineOutdatedError(EngineError):
    """The Engine is older than its state directory's database, and answers every request so until it stops.

    It answers as ever only the requests that stop it, its proof, a challenge for its stop and its stop.

    An Engine of a newer release of xrio brought the database to a version of its schema this one does not
    know, so this one reads and writes nothing more there. Stop the older xrio, or start it again on the newer
    release. ``details`` gives the version the database is at, ``databaseVersion``, and the newest this Engine
    knows, ``knownVersion``.
    """

    kind = "engine_outdated"


_by_type: dict[str, type[EngineError]] = {
    error.kind: error
    for error in (
        InvalidRequestError,
        UnauthorizedError,
        ForbiddenTargetError,
        NotFoundError,
        RateLimitedError,
        BlockedError,
        NavigationFailedError,
        RequestTimeoutError,
        ActionFailedError,
        InternalError,
        EngineOutdatedError,
    )
}


def _remade(kind: type[EngineError], report: ErrorReport, status: int | None, meta: FailureMeta | None) -> EngineError:
    return kind(report, status=status, meta=meta)


def error_from(report: ErrorReport, *, status: int | None = None, meta: FailureMeta | None = None) -> EngineError:
    """The error of the class for ``report``'s type, or an ``EngineError`` for a type this package does not know.

    Args:
        report: The error, as the Engine reported it, such as a failed page's ``error``.
        status: The HTTP status of the response that carried it, when one did.
        meta: How the Fetch that ended with it ran, when one of its attempts began.

    Returns:
        The error, ready to raise.
    """
    return _by_type.get(report.type, EngineError)(report, status=status, meta=meta)


class EngineConnectionError(XrioError):
    """The Engine could not be reached, or its connection failed.

    The Engine could not be reached or did not answer in time, or the
    connection ended or broke, as httpx's transport errors say. Or a job's
    events ended before its end, a Batch's ``batchEnded`` or the ``jobEnded`` of
    any other kind, or a ``failed`` event came, which
    ``job_events`` raises with where to follow on from, once an event has
    come or when its ``after`` is given.
    """


class UnexpectedResponseError(XrioError):
    """The Engine answered with something that is not in the contract's shape, or a body that does not decode."""

    def __init__(self, message: str, *, status: int | None = None) -> None:
        """Makes the error.

        Args:
            message: What was unexpected.
            status: The HTTP status of the response, when the client saw it.
        """
        super().__init__(message)
        self.status: int | None = status
        """The HTTP status of the response, when the client saw it: ``None`` for a body httpx reads inside its
        ``send``, before giving the response, as a redirect's that a caller's HTTP client follows, and for an
        error made without one."""


class KeyFileError(XrioError):
    """No API key was given, and the Engine's key file could not be read, or is not one to read.

    As for an Engine not on a loopback address, whose key the key file does not hold; a state directory
    given empty, or given or named by ``XRIO_STATE_DIRECTORY`` and holding a NUL character, U+FFFD, bytes
    that are not UTF-8 or an unpaired surrogate that stands for no byte, or relative and read from a
    working directory that cannot be found, or whose name holds U+FFFD or bytes that are not UTF-8; or a
    default state directory that a relative home folder would make, on Windows one not fully qualified, or
    a ``HOME``, ``XDG_DATA_HOME``, ``USERPROFILE`` or ``LOCALAPPDATA`` that holds U+FFFD or bytes that are
    not UTF-8, or that no home folder to be found leaves unmade.
    """

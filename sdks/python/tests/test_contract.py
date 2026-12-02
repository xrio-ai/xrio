# SPDX-License-Identifier: MIT
"""The client's models against the OpenAPI document the Engine serves, so that the two cannot drift apart.

Each request and result is compared as a shape, which both JSON Schemas
reduce to: an object's fields, each with whether it is required and its own
shape; an array's items; a union's members; a literal's values; a
primitive's type; and whether ``null`` is taken. What the Engine checks of a
value on its own, such as a bound or a pattern, is left out.

Two readings differ by side. A field the client always writes, as an
action's ``type``, which pydantic gives as a default, counts as required on
the client's side; a document's ``default`` is the Engine's, for a field
left out, and makes nothing required. And ``null`` counts by direction: the
client may send it only where the Engine takes it, and must read it
wherever the Engine may write it. A part of a request, every model a request
holds, leaves a field it is not given out rather than sending ``null``, so
its fields send no ``null``; and the places the client's own builders write
``null`` are held to exactly the request fields whose ``null`` the contract
takes, at any depth.

The client reads openly where the contract can grow by a value, so that a
newer Engine's answer still reads: a result's literal that also takes any
text is compared by its known values all the same, and may not be sent; and
``UnknownEvent``, ``UnknownPage``, ``UnknownJob`` and ``UnknownPart``, which
take an event of a kind, a page of a status, and a job and a part of its
pages of a kind the client does not know, are the reader's own and match
none of the Engine's.

So a field added to the contract, or one whose name, type, values or
``null`` change, fails a test here until the client has it.
"""

import copy
from collections.abc import Callable, Iterator
from http import HTTPStatus
from typing import Any, cast, get_args, get_type_hints

import httpx
import pytest
from conftest import Engine
from pydantic import TypeAdapter, ValidationError

from xrio import ErrorReport, ErrorType, JobEvent, error_from
from xrio._client import (
    _MAX_TIMEOUT_MS,
    FAILED_EVENT,
    LAST_EVENT_ID,
    _fetch,
    _fetch_urls,
    _map,
    _search,
    _submit_batch,
    _submit_crawl,
)
from xrio._key_file import KEY_FORM
from xrio._models import (
    SITE_BYTES,
    BatchRequest,
    BatchResponse,
    CrawlOptions,
    CrawlRequest,
    CrawlResponse,
    CrawlWebhook,
    ErrorBody,
    FetchOptions,
    FetchRequest,
    FetchResponse,
    FetchUrlsRequest,
    FetchUrlsResponse,
    HealthResponse,
    JobEventResponse,
    JobPartResponse,
    JobResponse,
    MapOptions,
    MapRequest,
    MapResponse,
    NetworkQuietCondition,
    PageOptions,
    PersonaRequest,
    PlaybookResetResponse,
    PlaybookResponse,
    RetryRules,
    ScreenshotRequest,
    SearchOptions,
    SearchRequest,
    SearchResponse,
    SelectorCondition,
    TextCondition,
    TimeCondition,
    UnknownEvent,
    WaitAction,
    _Request,
)

Schema = dict[str, Any]
Shape = dict[str, Any]

# The operations the client does not send: the document itself; what the Engine says of itself, for which no SDK's
# call exists yet, a later change adding it; and the Engine's proof, its challenge for a stop and its stop, which only
# a client of the Engine's own machine that holds the key file's key sends.
NOT_SENT = {"/openapi.json", "/v1/engine", "/v1/engine/proof", "/v1/engine/challenge", "/v1/engine/stop"}

# Each operation the client sends, as the document names it, with what the client knows of it: each parameter it
# sends, where, its name, whether the operation requires it and its shape, as a job's id and the last event's
# sequence, sent as text; and the statuses of the answers it reads that are no error.
TEXT = {"kind": "string"}
OPERATIONS = {
    ("get", "/v1/health"): ({}, {"200"}),
    ("post", "/v1/fetch"): ({}, {"200"}),
    ("post", "/v1/search"): ({}, {"200"}),
    ("post", "/v1/map"): ({}, {"200"}),
    ("post", "/v1/batch"): ({}, {"202"}),
    ("post", "/v1/crawl"): ({}, {"202"}),
    ("get", "/v1/jobs/{id}"): ({("path", "id"): (True, TEXT)}, {"200"}),
    ("delete", "/v1/jobs/{id}"): ({("path", "id"): (True, TEXT)}, {"200"}),
    ("get", "/v1/jobs/{id}/pages"): ({("path", "id"): (True, TEXT), ("query", "cursor"): (False, TEXT)}, {"200"}),
    ("get", "/v1/jobs/{id}/events"): (
        {("path", "id"): (True, TEXT), ("header", LAST_EVENT_ID): (False, TEXT)},
        {"200"},
    ),
    ("get", "/v1/playbooks/{site}"): ({("path", "site"): (True, TEXT)}, {"200"}),
    ("delete", "/v1/playbooks/{site}"): ({("path", "site"): (True, TEXT)}, {"200"}),
}


@pytest.fixture(scope="module")
def document(engine: Engine) -> Schema:
    # Directly, as the clients reach an Engine on this machine: no proxy from the environment is sent the key.
    response = httpx.get(
        f"{engine.url}/openapi.json", headers={"authorization": f"Bearer {engine.key}"}, trust_env=False
    )
    response.raise_for_status()
    return cast("Schema", response.json())


def shape(schema: Schema, definitions: Schema, *, client: bool, request: bool = False, part: bool = False) -> Shape:  # noqa: C901, PLR0911, PLR0912 (one case for each kind of schema)
    """``schema``'s shape, its references read in ``definitions``, as the client's side or the Engine's reads it."""
    name = None
    while "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[-1]
        schema = definitions[name]
    # In a request, a model reached through a reference is one of its parts, and so is all it holds.
    part = part or (request and name is not None)
    # The reader's own fallback for what a newer Engine may add, in a result alone: in a request it would be sent.
    if (
        client
        and not request
        and schema.get("title", name) in {"UnknownEvent", "UnknownPage", "UnknownJob", "UnknownPart"}
    ):
        return {"kind": "fallback"}
    members = schema.get("anyOf", schema.get("oneOf"))
    if members is not None:
        shapes = [shape(member, definitions, client=client, request=request, part=part) for member in members]
        taken = [each for each in shapes if each["kind"] != "null"]
        flat = [member for each in taken for member in (each["members"] if each["kind"] == "union" else [each])]
        nullable = len(taken) < len(shapes) or any(each.get("nullable") for each in flat)
        flat = [{**each, "nullable": False} for each in flat]
        kinds = sorted(each["kind"] for each in flat)
        if kinds == ["literal", "string"]:
            # A literal open to any text: read by its known values, and any other the wire has.
            (known,) = (each for each in flat if each["kind"] == "literal")
            flat = [{**known, "open": True}]
        whole = flat[0] if len(flat) == 1 else {"kind": "union", "members": flat}
        return {**whole, "nullable": nullable}
    if "const" in schema:
        return {"kind": "literal", "values": {schema["const"]}}
    if "enum" in schema:
        return {"kind": "literal", "values": set(schema["enum"])}
    if "contentSchema" in schema:
        return {"kind": "json", "content": shape(schema["contentSchema"], definitions, client=client)}
    kind = schema.get("type")
    if kind == "object":
        required = set(schema.get("required", []))
        fields: dict[str, Shape] = {}
        for field_name, field in schema.get("properties", {}).items():
            # A field the operation refuses, as a Batch's ``screenshot``.
            if field.get("not") == {}:
                continue
            field_shape = shape(field, definitions, client=client, request=request, part=part)
            if client and part:
                # A part of a request, every model it holds, leaves a field it is not given out, sending no null.
                field_shape["nullable"] = False
            written = client and field.get("default") is not None
            fields[field_name] = {"required": field_name in required or written, "shape": field_shape}
        found: Shape = {"kind": "object", "fields": fields}
        # A map's values, when its schema gives them: free text as any value, as a document gives `details`, is no
        # shape of its own, so that only a map whose values are described is compared by them.
        map_values = schema.get("additionalProperties")
        if isinstance(map_values, dict) and map_values:
            found["values"] = shape(map_values, definitions, client=client, request=request, part=part)
        return found
    if kind == "array":
        items = schema.get("items") or schema.get("prefixItems", [{}])[0]
        return {"kind": "array", "items": shape(items, definitions, client=client, request=request, part=part)}
    return {"kind": kind or "any"}


def differences(ours: Shape, theirs: Shape, *, sending: bool, at: str = "") -> list[str]:  # noqa: C901, PLR0912 (a case for each kind of shape)
    """How the client's shape ``ours`` differs from the Engine's ``theirs``, each with where; none when they agree."""
    found: list[str] = []
    if sending and ours.get("nullable") and not theirs.get("nullable"):
        found.append(f"{at or '.'}: the client may send null, which the Engine does not take")
    if not sending and theirs.get("nullable") and not ours.get("nullable"):
        found.append(f"{at or '.'}: the Engine may write null, which the client does not read")
    if ours["kind"] == "union" and theirs["kind"] != "union":
        # A union of one member, as the job routes' unions of the kinds of job were while a Batch was the one kind,
        # which ``shape`` reads in the Engine's document as that member alone; the client's has the reader's fallback
        # beside it.
        known = [member for member in ours["members"] if member["kind"] != "fallback"]
        if len(known) == 1:
            return [*found, *differences(known[0], theirs, sending=sending, at=at)]
    if ours["kind"] != theirs["kind"]:
        return [*found, f"{at or '.'}: the client has {ours['kind']}, the Engine {theirs['kind']}"]
    if ours["kind"] == "literal":
        if ours["values"] != theirs["values"]:
            found.append(f"{at}: the client has {sorted(ours['values'])}, the Engine {sorted(theirs['values'])}")
        if sending and ours.get("open"):
            found.append(f"{at}: the client may send any text, where the Engine takes {sorted(theirs['values'])}")
        # A value the Engine has opened to any text, which a client that is closed there would refuse, or not send.
        if theirs.get("open") and not ours.get("open"):
            found.append(f"{at}: the Engine takes or writes any text, where the client has {sorted(ours['values'])}")
    elif ours["kind"] == "array":
        found += differences(ours["items"], theirs["items"], sending=sending, at=f"{at}[]")
    elif ours["kind"] == "json":
        found += differences(ours["content"], theirs["content"], sending=sending, at=at)
    elif ours["kind"] == "object":
        for name in sorted(ours["fields"].keys() ^ theirs["fields"].keys()):
            side = "client" if name in ours["fields"] else "Engine"
            found.append(f"{at}.{name}: only the {side} has it")
        for name in sorted(ours["fields"].keys() & theirs["fields"].keys()):
            mine, its = ours["fields"][name], theirs["fields"][name]
            if mine["required"] != its["required"]:
                found.append(f"{at}.{name}: required by the {'client' if mine['required'] else 'Engine'} alone")
            found += differences(mine["shape"], its["shape"], sending=sending, at=f"{at}.{name}")
        if "values" in ours or "values" in theirs:
            any_value: Shape = {"kind": "any"}
            found += differences(
                ours.get("values", any_value), theirs.get("values", any_value), sending=sending, at=f"{at}{{}}"
            )
    elif ours["kind"] == "union":
        # The reader's fallback for what the Engine may add matches none of the Engine's members.
        mine = {**ours, "members": [member for member in ours["members"] if member["kind"] != "fallback"]}
        unmatched = [
            (side, member)
            for side, members, others in [("client", mine, theirs), ("Engine", theirs, mine)]
            for member in members["members"]
            if not any(
                not differences(*((member, other) if side == "client" else (other, member)), sending=sending)
                for other in others["members"]
            )
        ]
        found += [f"{at or '.'}: a member only the {side} has: {member}" for side, member in unmatched]
    return found


def test_a_fallback_is_the_readers_own_in_a_result_alone() -> None:
    # In a request, an UnknownEvent is a member the Engine does not take, and fails the comparison.
    schema = TypeAdapter(UnknownEvent).json_schema(by_alias=True, mode="validation")
    assert shape(schema, {}, client=True)["kind"] == "fallback"
    assert shape(schema, {}, client=True, request=True)["kind"] == "object"


def test_a_union_of_one_member_and_the_readers_fallback_is_compared_as_that_member() -> None:
    batch = {
        "kind": "object",
        "fields": {"kind": {"required": True, "shape": {"kind": "literal", "values": {"batch"}}}},
    }
    other = {"kind": "object", "fields": {"id": {"required": True, "shape": {"kind": "string"}}}}
    ours = {"kind": "union", "members": [batch, {"kind": "fallback"}]}
    assert differences(ours, batch, sending=False) == []
    assert differences(ours, other, sending=False) != []
    # Two members beside the fallback are no one member, and are no object.
    assert differences({**ours, "members": [batch, other, {"kind": "fallback"}]}, batch, sending=False) != []


def test_a_value_the_engine_opens_to_any_text_fails_a_client_that_is_closed_there() -> None:
    closed = {"kind": "literal", "values": {"ok"}}
    opened = {"kind": "literal", "values": {"ok"}, "open": True}
    for sending in [True, False]:
        assert differences(closed, opened, sending=sending) != []
        assert differences(closed, closed, sending=sending) == []
    assert differences(opened, closed, sending=False) == []
    assert differences(opened, closed, sending=True) != []


def sdk(model: type[Any], *, request: bool = False) -> Shape:
    """The shape of what the client reads, or with ``request`` sends, as ``model``."""
    schema = TypeAdapter(model).json_schema(by_alias=True, mode="validation")
    return shape(schema, schema.get("$defs", {}), client=True, request=request)


def engine_shape(schema: Schema, document: Schema) -> Shape:
    return shape(schema, document["components"]["schemas"], client=False)


def content(response_or_body: Schema, media_type: str = "application/json") -> Schema:
    return cast("Schema", response_or_body["content"][media_type]["schema"])


def resolved(schema: Schema, document: Schema) -> Schema:
    while "$ref" in schema:
        schema = document["components"]["schemas"][schema["$ref"].rsplit("/", 1)[-1]]
    return schema


def alternatives(schema: Schema, document: Schema) -> Iterator[Schema]:
    """Each member of ``schema`` when it is a union, or ``schema`` alone, its references read."""
    for member in schema.get("anyOf", [schema]):
        yield resolved(member, document)


def test_the_client_sends_each_operation_the_engine_serves_and_reads_each_success_it_answers(
    document: Schema,
) -> None:
    served = {
        (method, path): (
            {
                (parameter["in"], parameter["name"]): (
                    parameter.get("required", False),
                    engine_shape(parameter["schema"], document),
                )
                for parameter in operation.get("parameters", [])
            },
            {status for status in operation["responses"] if int(status) < HTTPStatus.BAD_REQUEST},
        )
        for path, item in document["paths"].items()
        for method, operation in item.items()
        # What the Engine says of itself is not sent yet: a later change adds the SDKs' call for it. Its proof, its
        # challenge and its stop are for clients of its own machine that hold the key file's key alone.
        if path not in NOT_SENT
    }
    assert served == OPERATIONS


def test_a_fetch_of_one_url_or_several_is_sent_as_the_engine_takes_it(document: Schema) -> None:
    taken = content(document["paths"]["/v1/fetch"]["post"]["requestBody"])
    one, several = alternatives(taken, document)
    assert differences(sdk(FetchRequest, request=True), engine_shape(one, document), sending=True) == []
    assert differences(sdk(FetchUrlsRequest, request=True), engine_shape(several, document), sending=True) == []


# The keywords of JSON Schema the readings below are written for, in the places the request schemas use them today:
# those the request schemas use, references followed, and oneOf and const, which they read too. A test fails on any
# other a request schema comes to use, at any depth, and on a keyword beside a reference or a map's schema of values,
# which the readings do not read.
READ = {
    "$ref",
    "additionalProperties",
    "anyOf",
    "const",
    "default",
    "description",
    "enum",
    "items",
    "maxItems",
    "maxLength",
    "maximum",
    "minItems",
    "minLength",
    "minimum",
    "not",
    "oneOf",
    "pattern",
    "prefixItems",
    "properties",
    "required",
    "type",
    "uniqueItems",
}


def admits_null(schema: Schema | bool, document: Schema, seen: frozenset[str] = frozenset()) -> bool:  # noqa: FBT001 (a boolean schema is a schema)
    """Whether ``schema`` takes ``null``, for the keywords the document is written in, its references read.

    Every keyword of a schema must take the value: ``type`` when it names ``null``, ``enum`` and ``const`` when they
    hold it, ``anyOf`` when a member takes it, ``oneOf`` when exactly one does, ``not`` when its schema does not, and
    the keywords beside a ``$ref`` as well as the schema it refers to; a keyword about objects, arrays, text or
    numbers takes any value of another kind. A boolean schema takes every value or none.
    """
    if isinstance(schema, bool):
        return schema
    if "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[-1]
        beside = {key: value for key, value in schema.items() if key != "$ref"}
        if name in seen:
            return False
        target = document["components"]["schemas"][name]
        return admits_null(target, document, seen | {name}) and admits_null(beside, document, seen)
    kind = schema.get("type")
    takes = [
        kind is None or kind == "null" or (isinstance(kind, list) and "null" in kind),
        "enum" not in schema or None in schema["enum"],
        "const" not in schema or schema["const"] is None,
        "anyOf" not in schema or any(admits_null(member, document, seen) for member in schema["anyOf"]),
        "oneOf" not in schema or sum(admits_null(member, document, seen) for member in schema["oneOf"]) == 1,
        "not" not in schema or not admits_null(schema["not"], document, seen),
    ]
    return all(takes)


def takes_null(
    schema: Schema, document: Schema, at: tuple[str, ...] = (), seen: frozenset[str] = frozenset()
) -> set[tuple[str, ...]]:
    """Each place in ``schema`` that takes ``null``, a field or an array's items, as its path of contract names."""
    name = schema["$ref"].rsplit("/", 1)[-1] if "$ref" in schema else None
    if name in seen:
        return set()
    if name is not None:
        seen = seen | {name}
    schema = resolved(schema, document)
    found: set[tuple[str, ...]] = set()
    members: list[Schema] = schema.get("anyOf") or schema.get("oneOf") or []
    for member in members:
        found |= takes_null(member, document, at, seen)
    for field_name, field in schema.get("properties", {}).items():
        # Whether the field takes null is read afresh, so that a field that refers back to its parent is read whole.
        if admits_null(field, document):
            found.add((*at, field_name))
        found |= takes_null(field, document, (*at, field_name), seen)
    for item in array_items(schema):
        if admits_null(item, document):
            found.add((*at, "[]"))
        if not isinstance(item, bool):
            found |= takes_null(item, document, (*at, "[]"), seen)
    return found


def array_items(schema: Schema) -> list[Schema | bool]:
    """The schemas of an array's items, at its one place for them: those its prefixItems give, then its items.

    With no items beside prefixItems, the items past them are any value, ``null`` among them; and past a ``maxItems``
    that prefixItems already reach, there are none.
    """
    first: list[Schema | bool] = schema.get("prefixItems", [])
    reached = "maxItems" in schema and schema["maxItems"] <= len(first)
    tail: list[Schema | bool] = []
    if "items" in schema:
        tail = [schema["items"]]
    elif "prefixItems" in schema:
        tail = [True]
    return [*first, *([] if reached else tail)]


# The keywords whose values are data, not schemas, so that a default's or an example's keys are not read as keywords.
VALUES = {"$ref", "enum", "const", "default", "examples", "description"}


def keywords(schema: object, document: Schema, seen: frozenset[str] = frozenset()) -> set[str]:
    """Every keyword ``schema`` uses, at any depth, references followed, but the names of an object's properties."""
    if isinstance(schema, list):
        return {key for held in schema for key in keywords(held, document, seen)}
    if not isinstance(schema, dict):
        return set()
    found = set(schema)
    if "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[-1]
        if name not in seen:
            found |= keywords(document["components"]["schemas"][name], document, seen | {name})
        # A keyword beside a reference is not read by the readings, which read the schema referred to, but for these.
        found |= {f"{key} beside $ref" for key in schema.keys() - {"$ref", "default", "description"}}
    if isinstance(schema.get("additionalProperties"), dict):
        # A map's values are not read by the readings either: today the request schemas take no map.
        found.add("additionalProperties as a schema")
    for key, held in schema.items():
        if key == "properties" and isinstance(held, dict):
            found |= {used for field in held.values() for used in keywords(field, document, seen)}
        elif key not in VALUES:
            found |= keywords(held, document, seen)
    return found


def nulls(value: object, at: tuple[str, ...] = ()) -> set[tuple[str, ...]]:
    """Each place in a body that holds ``null``, as its path of the contract's names, an array's items as ``[]``."""
    if value is None:
        return {at}
    if isinstance(value, dict):
        return {path for key, held in value.items() for path in nulls(held, (*at, key))}
    if isinstance(value, list):
        return {path for held in value for path in nulls(held, (*at, "[]"))}
    return set()


def sent_as_null(build: Callable[[Any], Any], options: type[Any]) -> set[tuple[str, ...]]:
    """Each place in the bodies the client's own builder of a request writes that holds ``null``.

    Each option is given ``None`` alone, and the whole body the builder writes is read: an option it refuses writes
    no body, and one it leaves out no ``null``.
    """
    sent: set[tuple[str, ...]] = set()
    for name in get_type_hints(options):
        try:
            body = build({name: None}).body
        except ValidationError:
            continue
        sent |= nulls(body)
    return sent


def request_parts() -> list[type[_Request]]:
    """Every model a request holds, each a part of it."""
    found: list[type[_Request]] = []
    waiting: list[type[_Request]] = [_Request]
    while waiting:
        for part in waiting.pop().__subclasses__():
            found.append(part)
            waiting.append(part)
    return found


def test_a_field_that_takes_null_through_a_union_or_a_reference_is_found() -> None:
    # A null in a member of a member, behind a reference, inside an array's items, is the field's all the same, and an
    # array's item that takes null is a place of its own.
    document = {"components": {"schemas": {"Frame": {"anyOf": [{"type": "string"}, {"anyOf": [{"type": "null"}]}]}}}}
    frame = {"$ref": "#/components/schemas/Frame"}
    action = {"type": "object", "properties": {"frame": frame}}
    formats = {
        "type": "array",
        "prefixItems": [{"type": "string"}],
        "items": {"anyOf": [{"type": "string"}, {"type": "null"}]},
    }
    schema = {
        "type": "object",
        "properties": {"url": {"type": "string"}, "actions": {"type": "array", "items": action}, "formats": formats},
    }
    assert takes_null(schema, document) == {("actions", "[]", "frame"), ("formats", "[]")}
    # The items past prefixItems, with no items beside them, are any value; and prefixItems' own items are read.
    open_tail = {"type": "array", "prefixItems": [{"type": "string"}]}
    first_null = {"type": "array", "prefixItems": [{"type": ["string", "null"]}], "items": {"type": "string"}}
    assert takes_null({"properties": {"formats": open_tail}}, {}) == {("formats", "[]")}
    assert takes_null({"properties": {"formats": first_null}}, {}) == {("formats", "[]")}
    # Past a maxItems its prefixItems already reach, an array has no item to take null.
    closed = {**open_tail, "maxItems": 1}
    assert takes_null({"properties": {"formats": closed}}, {}) == set()


def test_the_keywords_of_a_schema_are_read_through_its_references() -> None:
    document = {"components": {"schemas": {"Referer": {"allOf": [{"type": "string"}]}}}}
    schema = {"$ref": "#/components/schemas/Referer", "if": {}}
    assert {"allOf", "if"} <= keywords(schema, document)
    # A keyword beside a reference and a map's schema of values, which the readings do not read, are not in READ.
    beside = {"$ref": "#/components/schemas/Referer", "properties": {}, "description": "d"}
    assert keywords(beside, document) - READ == {"allOf", "properties beside $ref"}
    assert "additionalProperties as a schema" in keywords({"additionalProperties": {"type": "string"}}, {})


def test_null_is_read_in_each_form_json_schema_writes_it() -> None:
    nullable = {"components": {"schemas": {"Referer": {"anyOf": [{"type": "string"}, {"type": "null"}]}}}}
    referer = {"$ref": "#/components/schemas/Referer"}
    assert admits_null({"enum": ["a", None]}, {})
    assert admits_null({"const": None}, {})
    assert admits_null({"type": ["string", "null"]}, {})
    assert admits_null({"oneOf": [{"type": "string"}, {"type": "null"}]}, {})
    assert admits_null(schema=True, document={})
    assert admits_null(referer, nullable)
    # A oneOf that two members match, a schema that takes no null, and a reference whose own keywords refuse it.
    assert not admits_null({"oneOf": [{"type": "string"}, {"type": "null"}, {"enum": [None]}]}, {})
    assert not admits_null({"type": "string"}, {})
    assert not admits_null({"not": {}}, {})
    assert not admits_null(schema=False, document={})
    assert not admits_null({**referer, "not": {"type": "null"}}, nullable)


# A value for each field a part requires, so that each part can be made with its other fields None.
REQUIRED: dict[str, Any] = {
    "selector": "#go",
    "text": "t",
    "ms": 1,
    "code": "1",
    "for_": TextCondition(text="t"),
    "url": "https://hooks.example/",
    "secret": f"whsec_{'A' * 32}",
}
# Where in a Fetch's options each kind of part goes.
PLACES: list[tuple[type[_Request], str]] = [
    (PersonaRequest, "persona"),
    (ScreenshotRequest, "screenshot"),
    (RetryRules, "retry_rules"),
    (SelectorCondition, "wait_for"),
    (TextCondition, "wait_for"),
    (NetworkQuietCondition, "wait_for"),
    (TimeCondition, "wait_for"),
    (CrawlWebhook, "webhook"),
]


# The client's own builders of each request, with the options each takes.
BUILDERS: list[tuple[str, Callable[[Any], Any], type[Any]]] = [
    ("a Fetch", lambda options: _fetch("https://example.com/", options), FetchOptions),
    ("a Fetch of several URLs", lambda options: _fetch_urls(["https://example.com/"], options), FetchOptions),
    ("a Batch", lambda options: _submit_batch(["https://example.com/"], options), PageOptions),
    ("a Crawl", lambda options: _submit_crawl("https://example.com/", options), CrawlOptions),
]


def made_with_none(part: type[_Request], **given: object) -> _Request:
    """``part``, each field it requires given a value, ``given``'s as given, and each other field ``None``."""
    values = {name: REQUIRED[name] if field.is_required() else None for name, field in part.model_fields.items()}
    return part(**{name: value for name, value in {**values, **given}.items() if name != "type"})


def placed(part: _Request) -> dict[str, Any]:
    """Options that hold ``part`` where a request takes it."""
    place = next((name for kind, name in PLACES if isinstance(part, kind)), "actions")
    return {place: [part] if place == "actions" else part}


def test_a_part_of_a_request_writes_no_null() -> None:
    # Inside a part a field given None is left out, so that no part sends null: each part, made with every field it
    # does not require None, in the body each of the client's builders that takes it writes, holds none; and a wait
    # action, once for each kind of condition it holds, so that a condition's fields are read there too.
    conditions = [kind for kind, place in PLACES if place == "wait_for"]
    parts = [made_with_none(part) for part in request_parts()]
    parts += [made_with_none(WaitAction, for_=made_with_none(condition)) for condition in conditions]
    for part in parts:
        options = placed(part)
        for request, build, takes_options in BUILDERS:
            if set(options) <= set(get_type_hints(takes_options)):
                assert nulls(build(options).body) == set(), (type(part).__name__, request)


def test_the_parts_are_every_model_a_request_holds() -> None:
    # So that a model a request comes to hold that is no part, whose None pydantic would write as null, fails here.
    held = {
        name
        for request in (FetchRequest, FetchUrlsRequest, BatchRequest, CrawlRequest)
        for name in TypeAdapter(request).json_schema(by_alias=True, mode="validation").get("$defs", {})
    }
    assert held == {part.__name__ for part in request_parts()}


def test_a_client_sends_null_for_the_fields_whose_null_the_contract_takes_alone(document: Schema) -> None:
    # A client sends null only where the contract gives it a meaning, as referer's, a page reached from none; any other
    # None is refused at a request's top level and left out inside a part, as the test above shows of every part. So
    # the places the bodies the client's builders write hold null are the request fields whose null the contract
    # takes, at any depth. A field that comes to take null fails here until the client sends it so, and, inside a
    # part, until this test also gives it None there; and a request schema that comes to use a keyword the readings
    # are not written for, at any depth, references followed, fails here before it is read wrongly.
    fetch = content(document["paths"]["/v1/fetch"]["post"]["requestBody"])
    batch = content(document["paths"]["/v1/batch"]["post"]["requestBody"])
    crawl = content(document["paths"]["/v1/crawl"]["post"]["requestBody"])
    for taken in (fetch, batch, crawl):
        used = keywords(taken, document)
        assert used <= READ, sorted(used - READ)
    one, several = alternatives(fetch, document)
    bodies = [one, several, resolved(batch, document), resolved(crawl, document)]
    for (request, build, takes_options), taken in zip(BUILDERS, bodies, strict=True):
        assert sent_as_null(build, takes_options) == takes_null(taken, document), request


def test_a_search_is_sent_as_the_engine_takes_it_and_never_with_null(document: Schema) -> None:
    taken = content(document["paths"]["/v1/search"]["post"]["requestBody"])
    used = keywords(taken, document)
    assert used <= READ, sorted(used - READ)
    assert differences(sdk(SearchRequest, request=True), engine_shape(taken, document), sending=True) == []
    # No field of a Search takes null, and the client sends none.
    assert sent_as_null(lambda options: _search("rivers", options), SearchOptions) == takes_null(taken, document)
    assert takes_null(taken, document) == set()


def test_a_search_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/search"]["post"]["responses"]["200"])
    assert differences(sdk(SearchResponse), engine_shape(answered, document), sending=False) == []


def test_a_map_is_sent_as_the_engine_takes_it_and_never_with_null(document: Schema) -> None:
    taken = content(document["paths"]["/v1/map"]["post"]["requestBody"])
    used = keywords(taken, document)
    assert used <= READ, sorted(used - READ)
    assert differences(sdk(MapRequest, request=True), engine_shape(taken, document), sending=True) == []
    # No field of a Map takes null, and the client sends none.
    assert sent_as_null(lambda options: _map("https://example.com/", options), MapOptions) == takes_null(
        taken, document
    )
    assert takes_null(taken, document) == set()


def test_a_map_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/map"]["post"]["responses"]["200"])
    assert differences(sdk(MapResponse), engine_shape(answered, document), sending=False) == []


def test_a_batch_is_sent_as_the_engine_takes_it(document: Schema) -> None:
    taken = content(document["paths"]["/v1/batch"]["post"]["requestBody"])
    assert differences(sdk(BatchRequest, request=True), engine_shape(taken, document), sending=True) == []


def test_a_crawl_is_sent_as_the_engine_takes_it(document: Schema) -> None:
    taken = content(document["paths"]["/v1/crawl"]["post"]["requestBody"])
    assert differences(sdk(CrawlRequest, request=True), engine_shape(taken, document), sending=True) == []


def test_a_crawls_submission_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/crawl"]["post"]["responses"]["202"])
    assert differences(sdk(CrawlResponse), engine_shape(answered, document), sending=False) == []


def test_a_fetch_of_one_url_or_several_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/fetch"]["post"]["responses"]["200"])
    one, several = alternatives(answered, document)
    assert differences(sdk(FetchResponse), engine_shape(one, document), sending=False) == []
    assert differences(sdk(FetchUrlsResponse), engine_shape(several, document), sending=False) == []


def test_a_batchs_submission_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/batch"]["post"]["responses"]["202"])
    assert differences(sdk(BatchResponse), engine_shape(answered, document), sending=False) == []


@pytest.mark.parametrize("method", ["get", "delete"], ids=["read", "cancel"])
def test_a_job_of_any_kind_is_read_as_the_engine_answers_it(document: Schema, method: str) -> None:
    answered = content(document["paths"]["/v1/jobs/{id}"][method]["responses"]["200"])
    assert differences(sdk(JobResponse), engine_shape(answered, document), sending=False) == []


def test_a_part_of_a_jobs_pages_of_any_kind_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/jobs/{id}/pages"]["get"]["responses"]["200"])
    assert differences(sdk(JobPartResponse), engine_shape(answered, document), sending=False) == []


@pytest.mark.parametrize(
    ("method", "model"), [("get", PlaybookResponse), ("delete", PlaybookResetResponse)], ids=["read", "reset"]
)
def test_a_sites_playbook_is_read_and_reset_as_the_engine_answers_it(
    document: Schema, method: str, model: type[Any]
) -> None:
    answered = content(document["paths"]["/v1/playbooks/{site}"][method]["responses"]["200"])
    assert differences(sdk(model), engine_shape(answered, document), sending=False) == []


def numeric_bounds(schema: Schema, definitions: Schema, at: str = "") -> dict[str, tuple[object, object]]:
    """Each number's ``minimum`` and ``maximum`` in ``schema``, by its place, through unions and references."""
    while "$ref" in schema:
        schema = definitions[schema["$ref"].rsplit("/", 1)[-1]]
    found = {at: (schema.get("minimum"), schema.get("maximum"))} if schema.get("type") in {"integer", "number"} else {}
    for name, member in schema.get("properties", {}).items():
        found |= numeric_bounds(member, definitions, f"{at}.{name}")
    for member in schema.get("anyOf", []):
        found |= numeric_bounds(member, definitions, at)
    return found


@pytest.mark.parametrize(
    ("method", "model"), [("get", PlaybookResponse), ("delete", PlaybookResetResponse)], ids=["read", "reset"]
)
def test_a_playbooks_numbers_are_held_to_the_bounds_the_engine_names(
    document: Schema, method: str, model: type[Any]
) -> None:
    # The shapes leave bounds out, so that a count read as an int is a count; the reader also refuses a value outside
    # the contract's bounds, and these are the bounds it refuses by, each where the document gives one.
    answered = content(document["paths"]["/v1/playbooks/{site}"][method]["responses"]["200"])
    ours = model.model_json_schema()
    theirs = numeric_bounds(answered, document["components"]["schemas"])
    assert theirs
    assert numeric_bounds(ours, ours.get("$defs", {})) == theirs


@pytest.mark.parametrize("method", ["get", "delete"])
def test_a_site_is_held_to_the_length_the_engine_names(document: Schema, method: str) -> None:
    # The client refuses a Site past SITE_BYTES before sending it, and reads one past it as malformed: the bound is
    # the one each Playbook operation's description gives.
    assert f"in at most {SITE_BYTES} bytes." in document["paths"]["/v1/playbooks/{site}"][method]["description"]


def test_the_health_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/health"]["get"]["responses"]["200"])
    assert differences(sdk(HealthResponse), engine_shape(answered, document), sending=False) == []


def test_a_jobs_events_of_any_kind_are_read_as_the_engine_writes_them(document: Schema) -> None:
    written = content(document["paths"]["/v1/jobs/{id}/events"]["get"]["responses"]["200"], "text/event-stream")
    step, failure = alternatives(written, document)
    # The envelope the client reads: a step's id, name and data, and the failure's name and data, nothing else.
    assert (set(step["properties"]), set(step["required"])) == ({"id", "event", "data"}, {"id", "event", "data"})
    assert (set(failure["properties"]), set(failure["required"])) == ({"event", "data"}, {"event", "data"})
    assert failure["properties"]["event"]["enum"] == [FAILED_EVENT]
    # A step's id is the text the client sends back as the last event's id.
    assert engine_shape(step["properties"]["id"], document) == TEXT
    assert (
        differences(
            {"kind": "json", "content": sdk(JobEventResponse)},
            engine_shape(step["properties"]["data"], document),
            sending=False,
        )
        == []
    )
    assert (
        differences(
            {"kind": "json", "content": sdk(ErrorBody)},
            engine_shape(failure["properties"]["data"], document),
            sending=False,
        )
        == []
    )
    # Each step is named by its type.
    (kinds, _) = get_args(JobEvent)
    known = [get_args(kind)[0] for kind in get_args(kinds) if get_args(kind)[0] is not UnknownEvent]
    names = {get_args(kind.model_fields["type"].annotation)[0] for kind in known}
    assert engine_shape(step["properties"]["event"], document)["values"] == names


def test_each_type_of_error_has_a_class_of_its_own() -> None:
    # Its class's own kind, not the error's type, which a general EngineError takes from the wire for any type.
    for error_type in get_args(ErrorType):
        error = error_from(ErrorReport(type=error_type, message="m", retryable=False))
        assert type(error).kind == error_type


def test_each_error_is_read_as_the_engine_answers_it(document: Schema) -> None:
    error_types = set(get_args(ErrorType))
    answered: set[str] = set()
    for item in document["paths"].values():
        for operation in item.values():
            for status, response in operation["responses"].items():
                if int(status) < HTTPStatus.BAD_REQUEST:
                    continue
                for body in alternatives(content(response), document):
                    (error_type,) = body["properties"]["error"]["properties"]["type"]["enum"]
                    answered.add(error_type)
                    # The client reads every type with one model, and a meta beside those that carry one.
                    widened = copy.deepcopy(body)
                    widened["properties"]["error"]["properties"]["type"]["enum"] = sorted(error_types)
                    expected = sdk(ErrorBody)
                    if "meta" not in body["properties"]:
                        del expected["fields"]["meta"]
                    assert differences(expected, engine_shape(widened, document), sending=False) == [], error_type
    assert answered <= error_types


def test_a_key_is_held_to_the_form_the_engine_names(document: Schema) -> None:
    # The document names the key's form in its bearer scheme, as the contract writes it: the client's copy of the
    # form, which its refusals name and its pattern holds, is that text.
    bearer = document["components"]["securitySchemes"]["bearer"]
    assert bearer["description"].endswith(f", which is {KEY_FORM}")


def test_the_client_waits_for_a_fetch_a_search_or_a_map_as_long_as_the_engine_may_take(document: Schema) -> None:
    # The client's own wait for a Fetch, a Search or a Map is held to the longest time the contract gives any.
    fetch = resolved(content(document["paths"]["/v1/fetch"]["post"]["requestBody"])["anyOf"][0], document)
    search = resolved(content(document["paths"]["/v1/search"]["post"]["requestBody"]), document)
    map_ = resolved(content(document["paths"]["/v1/map"]["post"]["requestBody"]), document)
    for taken in (fetch, search, map_):
        (bounded,) = (
            each for each in alternatives(taken["properties"]["timeoutMs"], document) if each.get("type") == "integer"
        )
        assert bounded["maximum"] == _MAX_TIMEOUT_MS

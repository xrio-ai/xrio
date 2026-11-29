// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import * as Mcp from "../src/Mcp.ts"
import { key } from "./RestClient.ts"

/** What the MCP server answered a POST with: its status, headers, and the JSON-RPC messages its body held. */
export interface Posted {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  readonly messages: ReadonlyArray<unknown>
}

/** Sends a request of the Web's to what the Engine serves, as `RestClient.withHandler` gives a handler of them. */
export type Send = (request: Request) => Promise<Response>

/**
 * The JSON-RPC messages a response's body holds: one, as JSON, or each event
 * of a stream of server-sent events, whose data is one message.
 */
const messagesOf = (contentType: string | null, text: string): ReadonlyArray<unknown> => {
  if (text.trim() === "") return []
  if (contentType?.startsWith("text/event-stream") === true) {
    return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) =>
      JSON.parse(line.slice("data: ".length)) as unknown
    )
  }
  return [JSON.parse(text) as unknown]
}

/**
 * Posts `body` to the MCP server at its path (`Mcp.path`), as a client of its Streamable
 * HTTP transport does: as JSON, taking JSON or server-sent events back, with
 * the Engine's key unless `authorization` says otherwise, none when `null`,
 * and `headers` beside.
 */
export const post = async (
  send: Send,
  body: unknown,
  options: { readonly authorization?: string | null; readonly headers?: Readonly<Record<string, string>> } = {}
): Promise<Posted> => {
  const authorization = options.authorization === undefined ? `Bearer ${key}` : options.authorization
  const response = await send(
    new Request(`http://127.0.0.1${Mcp.path}`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(authorization === null ? {} : { authorization }),
        ...options.headers
      },
      body: JSON.stringify(body)
    })
  )
  const text = await response.text()
  return {
    status: response.status,
    headers: response.headers,
    text,
    messages: messagesOf(response.headers.get("content-type"), text)
  }
}

/**
 * Posts a request of 2026-07-28, which keeps no session: its revision in its
 * header and its metadata, its method in its own header too, with `params`
 * and `headers` beside, such as a session's id.
 */
export const stateless = (
  send: Send,
  method: string,
  params: Readonly<Record<string, unknown>> = {},
  headers: Readonly<Record<string, string>> = {}
) =>
  post(send, {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  }, { headers: { ...headers, "mcp-protocol-version": "2026-07-28", "mcp-method": method } })

/** The revision of the protocol the tests' client speaks. */
const protocolVersion = "2025-11-25"

/** A JSON-RPC answer to a request: its result, or its error. */
const Answer = Schema.Union([
  Schema.Struct({ id: Schema.Number, result: Schema.Unknown }),
  Schema.Struct({ id: Schema.Number, error: Schema.Struct({ code: Schema.Number, message: Schema.String }) })
])
const decodeAnswer = Schema.decodeUnknownSync(Answer)

/** A tool's result, as `tools/call` answers with one. */
export const ToolResult = Schema.Struct({
  content: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String })
    ])
  ),
  isError: Schema.optionalKey(Schema.Boolean)
})
export type ToolResult = typeof ToolResult.Type
const decodeToolResult = Schema.decodeUnknownSync(ToolResult)

/** The texts of a tool's result, in order. */
export const textsOf = (result: ToolResult): Array<string> =>
  result.content.flatMap((each) => each.type === "text" ? [each.text] : [])

/**
 * A session with the MCP server, as an agent's client opens one: it
 * initializes, says it has, and then sends each request with the session's
 * id and the protocol's revision, and `requests` of its own.
 */
export const openSession = async (send: Send) => {
  let id = 0
  const initialized = await post(send, {
    jsonrpc: "2.0",
    id: ++id,
    method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "xrio-tests", version: "1" } }
  })
  const sessionId = initialized.headers.get("mcp-session-id")
  if (sessionId === null) {
    throw new Error(`initialize answered ${initialized.status} with no session: ${initialized.text}`)
  }
  const headers = { "mcp-session-id": sessionId, "mcp-protocol-version": protocolVersion }
  await post(send, { jsonrpc: "2.0", method: "notifications/initialized" }, { headers })
  /** Sends a request of `method` with `params`, and gives its answer. */
  const request = async (method: string, params: unknown) => {
    const sent = ++id
    const posted = await post(send, { jsonrpc: "2.0", id: sent, method, params }, { headers })
    const answer = posted.messages.map((message) => decodeAnswer(message)).find((message) => message.id === sent)
    if (answer === undefined) throw new Error(`${method} answered ${posted.status} with no answer: ${posted.text}`)
    return answer
  }
  /** Calls the tool `name` with `args`, and gives its result. */
  const callTool = async (name: string, args: unknown): Promise<ToolResult> => {
    const answer = await request("tools/call", { name, arguments: args })
    if ("error" in answer) throw new Error(`tools/call ${name} failed: ${answer.error.message}`)
    return decodeToolResult(answer.result)
  }
  return { sessionId, headers, request, callTool }
}

/** The cursor a tool's result gives to read on, as its last text says it; none at its end. */
const cursorIn = (result: ToolResult): string | undefined => {
  const texts = textsOf(result)
  return texts.length < 2 ? undefined : /\{"cursor": "([^"]+)"\}/u.exec(texts.at(-1) ?? "")?.[1]
}

/** A tool's result read through every cursor it gives, by `call`, from `first`: each part's first text, in order. */
export const readToEnd = async (call: (args: unknown) => Promise<ToolResult>, first: unknown) => {
  const parts: Array<string> = []
  let result = await call(first)
  while (true) {
    parts.push(textsOf(result)[0] ?? "")
    const cursor = cursorIn(result)
    if (cursor === undefined) return parts
    // One part after another, as an agent reads them.
    result = await call({ cursor })
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Exit, Fiber, FiberSet, Option, Schema, Scope, Stream } from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import {
  acquireMade,
  type CdpSessionId,
  channelGone,
  defaultTimeout,
  type ForwardedAnswer,
  type ForwardedEvent,
  type ForwardedRefusal,
  serverError
} from "./Connection.ts"
import type { CdpError } from "./Errors.ts"
import type { Browser } from "./generated/protocol.ts"
import { type Follower, setUpCommand, type Target } from "./Targets.ts"

/** A DevTools client as `serve` reaches it: the messages it writes, and how a message reaches it. */
export interface Client {
  /** The text of each message the client writes, in order, ending when it disconnects. */
  readonly messages: Stream.Stream<string>
  /**
   * Gives the client one message. It is called in the step the connection
   * reads what the message answers or tells, so that the client gets its
   * answers and events in the order the browser sent them, but for the
   * answers `serve` gives itself, as to a command it refuses, and the answer
   * to a `Target.createTarget` whose page `serve` attaches for the client,
   * which waits until the client is told of the attachment, and so comes
   * after messages the browser sent later. It must take the message without
   * waiting, as by queueing it. One that throws ends the client's
   * connection, and no other.
   */
  readonly send: (message: string) => void
}

/**
 * The client can be served no more, though the browser can be reached: its
 * connection could not take a message, or the browser sent it one too long to
 * read, which leaves it short of what came on its channels. Only the client's
 * connection ends, and nothing of the browser's.
 */
export class ClientConnectionEnded extends Schema.TaggedError<ClientConnectionEnded>()("ClientConnectionEnded", {
  reason: Schema.String
}) {}

/**
 * Follows the targets of the BrowserContext `serve` confines the client to
 * with `follower` too, until the scope closes, as `Targets.follow` does. A
 * page open before, as one given to the client (`ServeOptions.pages`), is
 * not set up by `follower`: `serve` attaches the client to such a page
 * unheld, as the browser attaches pages already running.
 */
export type Follow = (follower: Follower) => Effect.Effect<unknown, CdpError, Scope.Scope>

/** What `serve` gives the client besides what it opens. */
export interface ServeOptions {
  /**
   * The pages of the BrowserContext open as `serve` starts that are the
   * client's, which whoever gave it the BrowserContext gave it with them,
   * each by its target id: none by default, as a Client Session holds none.
   * Each is given only at a URL a client may have, so one at a page of the
   * browser's own is never given. Any other page open as `serve` starts is
   * given only once it is shown to be the client's, as any page is, and an
   * id the browser does not list as a page of this BrowserContext gives
   * nothing. No caller in the Engine gives any: the driver's model tests do,
   * whose client has a page open as it connects.
   */
  readonly pages?: ReadonlyArray<string>
}

/** A command as a client writes it (the protocol's own form, `id` first). */
const ClientCommand = Schema.fromJsonString(Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  sessionId: Schema.optionalKey(Schema.String)
}))
type ClientCommand = typeof ClientCommand.Type
const decodeCommand = Schema.decodeUnknownExit(ClientCommand)
const decodeId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.Int })))

/**
 * The parameters by which a command names what it reaches, as the protocol
 * types them: a BrowserContext, a target, a channel, a window, a stream and a
 * URL, and whether a channel is opened flat. Decoded before a command is
 * checked, so that what is checked is what the browser reads; a command whose
 * one of them is of another type is refused.
 */
const Naming = Schema.Struct({
  browserContextId: Schema.optionalKey(Schema.String),
  targetId: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  windowId: Schema.optionalKey(Schema.Int),
  handle: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  flatten: Schema.optionalKey(Schema.Boolean)
})
const decodeNaming = Schema.decodeUnknownOption(Naming)
/** `Naming` without the channel, for a domain whose `sessionId` is no channel's, as a screencast's frame's number. */
const decodeNamingWithoutChannel = Schema.decodeUnknownOption(
  Naming.mapFields(({ sessionId: _channel, ...rest }) => rest)
)

// What `serve` reads of the commands it refuses by what a parameter asks (`refusalByParameters`): the files a drag
// drops, the permissions granted, the editing commands and keys of a key event, the button of a mouse event, and
// whether a new target is a tab.
const decodeDrag = Schema.decodeUnknownOption(
  Schema.Struct({ data: Schema.Struct({ files: Schema.optionalKey(Schema.Array(Schema.String)) }) })
)
const decodePermissions = Schema.decodeUnknownOption(Schema.Struct({ permissions: Schema.Array(Schema.String) }))
const decodePermission = Schema.decodeUnknownOption(
  Schema.Struct({
    permission: Schema.Struct({ name: Schema.String }),
    setting: Schema.Literals(["granted", "denied", "prompt"])
  })
)
const KeyEvent = Schema.Struct({
  modifiers: Schema.optionalKey(Schema.Int),
  key: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  windowsVirtualKeyCode: Schema.optionalKey(Schema.Int),
  commands: Schema.optionalKey(Schema.Array(Schema.String))
})
const decodeKey = Schema.decodeUnknownOption(KeyEvent)
const decodeMouse = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, button: Schema.optionalKey(Schema.String) })
)
const decodeNewTarget = Schema.decodeUnknownOption(Schema.Struct({ forTab: Schema.optionalKey(Schema.Boolean) }))
const decodeRecording = Schema.decodeUnknownOption(
  Schema.Struct({ captureArea: Schema.optionalKey(Schema.Literals(["target", "browserWindow"])) })
)

// What `serve` reads of the browser's events and answers: the fields that decide what the client may see,
// decoded rather than trusted, since a wrong one would show the client another BrowserContext's target.
const TargetInfo = Schema.Struct({
  targetId: Schema.String,
  type: Schema.String,
  url: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
  openerId: Schema.optionalKey(Schema.String),
  openerFrameId: Schema.optionalKey(Schema.String),
  browserContextId: Schema.optionalKey(Schema.String)
})
const decodeAttached = Schema.decodeUnknownOption(Schema.Struct({
  sessionId: Schema.String,
  targetInfo: TargetInfo,
  waitingForDebugger: Schema.Boolean
}))
const decodeDetached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }))
// An event's parameters, and its `targetInfo`, whole, to tell the client as the browser wrote them.
const decodeWhole = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const decodeWholeTarget = Schema.decodeUnknownOption(
  Schema.Struct({ targetInfo: Schema.Record(Schema.String, Schema.Unknown) })
)
const decodeTargetEvent = Schema.decodeUnknownOption(Schema.Struct({ targetInfo: TargetInfo }))
// A frame tree as `Page.getFrameTree` gives it, each frame's id, and a frame's storage key as `Storage.getStorageKey`
// gives it, which decide whether a pop-up is given.
interface FrameTree {
  readonly frame: { readonly id: string }
  readonly childFrames?: ReadonlyArray<FrameTree>
}
const FrameTreeSchema: Schema.Codec<FrameTree> = Schema.Struct({
  frame: Schema.Struct({ id: Schema.String }),
  childFrames: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<FrameTree> => FrameTreeSchema)))
})
const decodeFrameTree = Schema.decodeUnknownOption(Schema.Struct({ frameTree: FrameTreeSchema }))
const decodeStorageKey = Schema.decodeUnknownOption(Schema.Struct({ storageKey: Schema.String }))

// The browser's refusal of a storage key it cannot give, a document's of an origin of its own, as the first document
// of a window opened without an opener has.
const opaqueOrigin = /opaque origin/

// Logs a read that decides whether a pop-up is a client's and that could not be made: at the debug level when it is
// expected, once its target has gone, as one that closes while the pop-up is set up has, or for a document whose
// origin no storage key serializes, and as a warning otherwise.
const unread = (target: Target, reading: string, error?: CdpError) => {
  const expected = error?._tag === "CdpTargetGone"
    || (error?._tag === "CdpProtocolError" && opaqueOrigin.test(error.message))
  return (expected ? Effect.logDebug : Effect.logWarning)(
    "What decides whether a pop-up is a client's could not be read"
  ).pipe(Effect.annotateLogs({
    targetId: target.targetId,
    reading,
    failure: error === undefined ? "an answer not as the protocol gives it" : error._tag,
    ...(error === undefined || error.message === "" ? {} : { reason: error.message })
  }))
}

// A read on the driver's own channel to `target` that decides whether a pop-up is a client's: its answer decoded, and
// none, logged, should the browser refuse it or give one not as the protocol does.
const readDeciding = <A>(
  target: Target,
  reading: string,
  sent: Effect.Effect<unknown, CdpError>,
  decode: (answer: unknown) => Option.Option<A>
) =>
  sent.pipe(
    Effect.map(decode),
    Effect.tap((decoded) => Option.isNone(decoded) ? unread(target, reading) : Effect.void),
    Effect.catch((error) => Effect.as(unread(target, reading, error), Option.none<A>()))
  )

const decodeTargetId = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }))
const decodeTargetInfos = Schema.decodeUnknownOption(Schema.Struct({ targetInfos: Schema.Array(Schema.Unknown) }))
const decodeTargetInfo = Schema.decodeUnknownOption(TargetInfo)
const decodeWindow = Schema.decodeUnknownOption(Schema.Struct({ windowId: Schema.Int }))
const decodeStream = Schema.decodeUnknownOption(Schema.Struct({ stream: Schema.String }))
const decodeResourceStream = Schema.decodeUnknownOption(
  Schema.Struct({ resource: Schema.Struct({ stream: Schema.String }) })
)
const decodeBlob = Schema.decodeUnknownOption(Schema.Struct({ uuid: Schema.String }))

// The settings of `Target.setAutoAttach`, as a client gives them.
const AutoAttachSettings = Schema.Struct({
  autoAttach: Schema.Boolean,
  waitForDebuggerOnStart: Schema.Boolean,
  flatten: Schema.optionalKey(Schema.Boolean),
  filter: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    exclude: Schema.optionalKey(Schema.Boolean)
  })))
})
const decodeAutoAttach = Schema.decodeUnknownOption(AutoAttachSettings)
type TargetFilter = NonNullable<typeof AutoAttachSettings.Type["filter"]>

/** The filter the browser applies when a client gives none: every target but the browser's own and tabs. */
const defaultFilter: TargetFilter = [{ type: "browser", exclude: true }, { type: "tab", exclude: true }, {}]

/** Whether `filter` takes targets of `type`, as the browser reads one: its first entry of that type, or of any, decides. */
const takes = (filter: TargetFilter, type: string) => {
  const entry = filter.find((candidate) => candidate.type === undefined || candidate.type === type)
  return entry !== undefined && entry.exclude !== true
}

// The browser's codes beside `serverError`: a command it does not know, a message it cannot read, one that is no
// command, and parameters it cannot take.
const methodNotFound = -32601
const parseError = -32700
const invalidRequest = -32600
const invalidParams = -32602

/**
 * The domains whose commands a client may send to its targets: those that act
 * on the target a channel reaches, or on its BrowserContext. Every other is
 * refused, so that a domain a later browser adds reaches nothing until it is
 * weighed: `Xrio`, the Engine's own; `Tethering`, which listens on the
 * machine's ports; `Tracing`, which records every process of the browser;
 * `SystemInfo`, which describes the machine and the browser's processes;
 * `Memory`, some of whose commands act on the whole browser; `Extensions`,
 * which loads code from the machine's folders into the browser; `PWA`, which
 * installs apps; `Cast`, which sends to devices on the network;
 * `DeviceAccess`, which picks one of the machine's devices, such as a nearby
 * Bluetooth one, for a page that asks for it; and the emulation of Bluetooth
 * and smart cards, which is the whole browser's.
 * `Browser`, `IO`, `Storage` and `Target` have commands that reach past the
 * target, and so rules of their own; a few commands of the others are
 * refused too (`refusedCommands`).
 */
const targetDomains: ReadonlySet<string> = new Set([
  "Accessibility",
  "Animation",
  "Audits",
  "Autofill",
  "BackgroundService",
  "Browser",
  "CSS",
  "CacheStorage",
  "Console",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "DOMStorage",
  "Debugger",
  "DeviceOrientation",
  "Emulation",
  "EventBreakpoints",
  "FedCm",
  "Fetch",
  "FileSystem",
  "HeadlessExperimental",
  "HeapProfiler",
  "IO",
  "IndexedDB",
  "Input",
  "Inspector",
  "LayerTree",
  "Log",
  "Media",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "PerformanceTimeline",
  "Preload",
  "Profiler",
  "Runtime",
  "Schema",
  "Security",
  "ServiceWorker",
  "Storage",
  "Target",
  "WebAudio",
  "WebAuthn"
])

/**
 * The commands of the four domains that reach past one target that a client
 * may send, on the browser's channel or a target's. Of `Browser`, those of its
 * own BrowserContext and its windows: not `Browser.close`, nor any that
 * crashes the browser, runs one of its commands or reads its command line.
 * Of `Target`, those of its own targets: none that makes, disposes of or
 * lists BrowserContexts but `getBrowserContexts`, which `serve` answers, and
 * none that attaches to the browser itself or opens a target's channel to the
 * browser's. Of `IO`, those of the streams it was given. Every `Storage`
 * command goes on a target's channel, where it acts on the target's
 * BrowserContext; on the browser's, its cookie commands alone, which name
 * one.
 */
const browserCommands: ReadonlySet<string> = new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
  "Browser.getWindowForTarget",
  "Browser.getWindowBounds",
  "Browser.setWindowBounds",
  "Browser.setContentsSize",
  "IO.read",
  "IO.close",
  "IO.resolveBlob",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.createTarget",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.closeTarget",
  "Target.activateTarget"
])

// Why each kind of command is refused.
const filesRefused = "a page takes no file of the machine by its path here"
const clipboardRefused =
  "the clipboard is the whole browser's, which every browser context shares, so nothing reads it here"
const screensRefused = "the screens are the whole browser's, which every browser context shares"
const permissionRefused =
  "a page is granted only the permissions of its own storage and of the web here, none that reaches the machine"
const tabRefused = "with forTab it opens a tab, and this connection is served pages, not tabs"
const windowRecordingRefused =
  "a recording of the browser's window holds its own UI and the window's other tabs, beyond the target"

/**
 * The commands of the domains a target's channel takes that reach past it
 * all the same, which are refused on every channel, each with why:
 * `DOM.setFileInputFiles`, which gives a page the machine's files by their
 * paths, and the commands of the screens a headless browser has, which every
 * BrowserContext shares and which describe the machine's own in a browser
 * with windows.
 */
const refusedCommands: ReadonlyMap<string, string> = new Map([
  ["DOM.setFileInputFiles", filesRefused],
  ["Emulation.getScreenInfos", screensRefused],
  ["Emulation.addScreen", screensRefused],
  ["Emulation.updateScreen", screensRefused],
  ["Emulation.removeScreen", screensRefused],
  ["Emulation.setPrimaryScreen", screensRefused]
])

/** The permissions that read or write the clipboard, as `Browser.grantPermissions` and `Browser.setPermission` name them. */
const clipboardPermissions: ReadonlySet<string> = new Set([
  "clipboardReadWrite",
  "clipboardSanitizedWrite",
  "clipboard-read",
  "clipboard-write"
])

/**
 * The permissions a client may grant its BrowserContext, as
 * `Browser.grantPermissions` names them: those of its own storage and of the
 * web alone. Every other reaches the machine, or what every BrowserContext of
 * the browser shares, unless the browser answers it from the Session: its
 * devices (cameras, microphones, MIDI, sensors, NFC, smart cards, printers,
 * headsets), its screens and their capture, its fonts, its location, whether
 * its user is idle, the services on its loopback and local network, its
 * keyboard and pointer, and its power. An allowlist, as `targetDomains` is,
 * so that a permission a later browser adds is refused until it is weighed.
 */
const grantablePermissions: ReadonlySet<string> = new Set(
  [
    "backgroundFetch",
    "backgroundSync",
    "durableStorage",
    "paymentHandler",
    "periodicBackgroundSync",
    "storageAccess"
  ] satisfies ReadonlyArray<Browser.PermissionType>
)

/**
 * The same permissions as `Browser.setPermission` names them, by the
 * Permissions API's names, which the protocol does not type. A setting of
 * `denied` or `prompt`, neither of which grants a permission, is taken
 * whatever it names.
 */
const grantableDescriptors: ReadonlySet<string> = new Set([
  "background-fetch",
  "background-sync",
  "persistent-storage",
  "payment-handler",
  "periodic-background-sync",
  "storage-access"
])

/** Why granting the permission `name`, in `grantable`'s names, is refused, if it is. */
const permissionRefusal = (name: string, grantable: ReadonlySet<string>) =>
  clipboardPermissions.has(name) ? clipboardRefused : grantable.has(name) ? undefined : permissionRefused

// The key event's modifiers, as the protocol numbers them: Control, Meta (Command), and Shift.
const control = 2
const meta = 4
const shift = 8
// The Windows virtual key codes of V and Insert, which a key event may name its key by alone.
const virtualKeyV = 86
const virtualKeyInsert = 45
// The highest Windows virtual key code: each is one byte.
const maxVirtualKey = 255

/**
 * Whether a key event pastes: by an editing command it names, or as the keys
 * that paste in a text field, which a page takes as the user's own paste, with
 * no permission: a keyboard's own Paste key, Control or Command with V, and
 * Shift with Insert.
 */
const pastes = (key: typeof KeyEvent.Type) => {
  if (key.commands?.some((command) => command.toLowerCase().startsWith("paste")) === true) return true
  if (key.key === "Paste" || key.code === "Paste") return true
  const modifiers = key.modifiers ?? 0
  const isV = key.key?.toLowerCase() === "v" || key.code === "KeyV" || key.windowsVirtualKeyCode === virtualKeyV
  const isInsert = key.key === "Insert" || key.code === "Insert" || key.windowsVirtualKeyCode === virtualKeyInsert
  return ((modifiers & (control | meta)) !== 0 && isV) || ((modifiers & shift) !== 0 && isInsert)
}

/** The refusal of the command `method` for `why`. */
const commandRefusal = (method: string, why: string) => refusal(`${method} is refused: ${why}`)

/**
 * The refusal, with its code, of a command by what its parameters ask, or of
 * one whose parameters are not of the protocol's types:
 *
 * - **The machine's files:** a drag that drops files by their paths, as
 *   `DOM.setFileInputFiles` gives them.
 * - **The clipboard,** the browser's, every BrowserContext's alike, and in a
 *   browser with windows its display's: a permission to read or write it, a
 *   key event that pastes from it, and the press or release of a mouse's
 *   middle button, which on Linux pastes the text last selected in any of the
 *   browser's pages. A copy, which only writes it, is left: nothing a
 *   confined client or the Engine sends reads it, so it reaches no other
 *   Session.
 * - **Other permissions,** but `grantablePermissions`.
 * - **A tab:** `Target.createTarget` with `forTab`, since `serve` attaches
 *   pages, and no tab, at the browser's level, so the answer, which names
 *   the tab, would wait out the bound of a page's set-up for an attachment
 *   never told.
 * - **A key code above one byte:** a `windowsVirtualKeyCode`, which the
 *   protocol types as any integer, with bits above its byte, which reads as a
 *   key with modifiers that `pastes` would not see; refused as of the wrong
 *   type.
 */
const refusalByParameters = (
  method: string,
  params: Readonly<Record<string, unknown>>
): ForwardedRefusal | undefined => {
  // A parameter of another type than the protocol's is refused, as `Naming` refuses one, so that what is checked
  // is what the browser reads.
  const decodedOrRefused = <A>(decoded: Option.Option<A>, reason: (value: A) => string | undefined) =>
    Option.match(decoded, {
      onNone: () => refusal(`${method} takes parameters of the protocol's types`, invalidParams),
      onSome: (value) => {
        const why = reason(value)
        return why === undefined ? undefined : commandRefusal(method, why)
      }
    })
  switch (method) {
    case "Input.dispatchDragEvent":
      return decodedOrRefused(
        decodeDrag(params),
        ({ data }) => (data.files?.length ?? 0) > 0 ? filesRefused : undefined
      )
    case "Browser.grantPermissions":
      return decodedOrRefused(
        decodePermissions(params),
        ({ permissions }) => {
          const refusals = permissions.map((permission) => permissionRefusal(permission, grantablePermissions))
          // The clipboard's reason first, should it be among them.
          return refusals.find((why) => why === clipboardRefused) ?? refusals.find((why) => why !== undefined)
        }
      )
    case "Browser.setPermission":
      return decodedOrRefused(
        decodePermission(params),
        ({ permission, setting }) =>
          setting === "granted" ? permissionRefusal(permission.name, grantableDescriptors) : undefined
      )
    case "Target.createTarget":
      return decodedOrRefused(decodeNewTarget(params), ({ forTab }) => forTab === true ? tabRefused : undefined)
    case "Page.startScreenRecording":
      return decodedOrRefused(
        decodeRecording(params),
        ({ captureArea }) => captureArea === "browserWindow" ? windowRecordingRefused : undefined
      )
    case "Input.dispatchKeyEvent": {
      const key = decodeKey(params)
      // A Windows virtual key code is one byte: one with more, as modifiers beside it, is no key `pastes` reads.
      const code = Option.getOrUndefined(key)?.windowsVirtualKeyCode
      if (code !== undefined && (code < 0 || code > maxVirtualKey)) {
        return refusal(`${method} takes a windowsVirtualKeyCode of one byte, as Windows' are`, invalidParams)
      }
      return decodedOrRefused(key, (decoded) => pastes(decoded) ? clipboardRefused : undefined)
    }
    case "Input.dispatchMouseEvent":
    case "Input.emulateTouchFromMouseEvent":
      return decodedOrRefused(
        decodeMouse(params),
        ({ button, type }) =>
          button === "middle" && (type === "mousePressed" || type === "mouseReleased") ? clipboardRefused : undefined
      )
    default:
      return undefined
  }
}

/**
 * The commands that set where a BrowserContext's downloads go, which may not
 * name a folder: one that asks to save them, in the folder it names, denies
 * them instead, so that no client chooses where the browser writes on the
 * machine. Leaving the browser's own handling, which saves them in its own
 * folder, as the Engine's own Sessions do, is taken as it is.
 */
const downloadCommands: ReadonlySet<string> = new Set(["Browser.setDownloadBehavior", "Page.setDownloadBehavior"])

/** The domains of which a target's channel takes only the commands of `browserCommands`. */
const limitedDomains: ReadonlySet<string> = new Set(["Browser", "IO", "Target"])

/** The domains whose commands name a BrowserContext, a target, a channel, a window or a stream (`Naming`). */
const namingDomains: ReadonlySet<string> = new Set(["Browser", "IO", "Storage", "Target"])

/**
 * The commands that act on a BrowserContext the browser takes for its default
 * one when they name none, which `serve` makes the client's own.
 */
const contextCommands: ReadonlySet<string> = new Set([
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Target.createTarget"
])

/** The commands that name a window, which must be one of the client's own targets'. */
const windowCommands: ReadonlySet<string> = new Set([
  "Browser.getWindowBounds",
  "Browser.setWindowBounds",
  "Browser.setContentsSize"
])

/**
 * The commands that take a URL to open or load, and the browser loads: one
 * that names a URL `opensAllowed` refuses is refused.
 */
const openingCommands: ReadonlySet<string> = new Set([
  "Target.createTarget",
  "Page.navigate",
  "Network.loadNetworkResource",
  "Fetch.continueRequest"
])

/** The schemes a client's page may be opened at. */
const openableSchemes: ReadonlySet<string> = new Set(["http:", "https:", "data:"])

// Whether a serialized origin or storage key starts with a web page's scheme: as a `blob:` URL carries one when a web
// page made the blob, and a storage key a web page's document has.
const webOrigin = /^https?:\/\//

/**
 * Whether `url` is the empty page: `about:blank`, with any query or
 * fragment, or the empty URL a target has before the browser names it.
 */
const isBlank = (url: string) => {
  if (url === "") return true
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  return parsed.protocol === "about:" && parsed.pathname === "blank"
}

/**
 * Whether a client may open or load `url`: a web page, data, a blob a web
 * page made, by the origin it carries, or an empty page, `about:blank` or
 * the empty URL the browser takes for it. Every other is refused: a file, so
 * that no client reads the machine's files through a page; and the browser's
 * own pages, which reach the whole browser, as `chrome://inspect` lists
 * every BrowserContext's targets: any `about:` URL but `about:blank` is one
 * of them, and so are `chrome:`, `devtools:` and the rest. A URL the URL
 * Standard cannot read is refused too.
 */
export const opensAllowed = (url: string): boolean => {
  if (url === "") return true
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  // A blob by the origin it carries: one of a web page's, not the browser's own, as `blob:chrome-extension://...`.
  if (parsed.protocol === "blob:") return webOrigin.test(parsed.origin)
  return openableSchemes.has(parsed.protocol) || isBlank(url)
}

/**
 * The kinds of target a client is given: a page, and the frames and workers
 * that run in its pages, as a browser's own auto-attach gives them. A target
 * of another kind, such as print preview's dialog, of the kind `other`, is
 * the browser's own.
 */
const clientTypes: ReadonlySet<string> = new Set(["page", "iframe", "worker", "service_worker", "shared_worker"])

/**
 * Whether a target may be the client's, by what the browser says of it and
 * by what the client has (`standing`): one of a kind it is given, at a URL
 * it may open (`opensAllowed`), a `blob:` one by the origin it carries, or
 * at an error page's, which a navigation that failed shows. At the empty
 * page, `about:blank` or no URL yet, a document holds whatever made it,
 * which the browser does not always name, and a page's URL shows nothing of
 * whose page it is, so a page is given only as it can be shown to be the
 * client's, at any URL, and by its URL as well: one the client opened itself
 * (`Standing.made`); one it has already, a page given to it as `serve`
 * started among them (`ServeOptions.pages`); or one the frame that opened
 * it, which the browser names in `openerFrameId`, is a target of the
 * client's, the opener page's own frame or a frame target the client was
 * given, or was shown to be the client's as the pop-up was set up
 * (`Standing.openerShown`). A page whose opener frame the browser does not
 * name, and that the client did not open, is not given, at any URL. A frame
 * at the empty page is given only when the client has it already, since
 * another frame may have navigated it there; and a frame at any other URL,
 * `about:srcdoc` among them, only when its parent is a target of the
 * client's, since its parent embeds it and may navigate it: the PDF viewer's
 * frame holds a frame at the PDF's own web URL, which the viewer drives. A
 * frame or worker with no URL yet is not given: the browser attaches each
 * frame in a process of its own before it names the URL it loads, the PDF
 * viewer's as any other. A page or frame of the browser's own is never the
 * client's, though the browser opens it in the client's BrowserContext, as
 * it opens the PDF viewer's frame at a `chrome-extension:` URL and print
 * preview at `chrome://print/`, since it reaches the whole browser or the
 * machine.
 */
const givable = (
  target: {
    readonly targetId: string
    readonly type: string
    readonly url: string
    readonly parentId?: string | undefined
    readonly openerId?: string | undefined
    readonly openerFrameId?: string | undefined
  },
  standing: Standing
) => {
  if (!clientTypes.has(target.type)) return false
  const { targetId, url } = target
  if (judgedByOpener(target)) {
    // The frame that opened it, whose origin its empty document takes, which the browser names in `openerFrameId`.
    const opener = target.openerFrameId
    const shown = standing.made(targetId) || standing.given(targetId) || standing.openerShown(targetId)
      || (opener !== undefined && standing.given(opener))
    if (!shown || isBlank(url)) return shown
  }
  if (url === "") return false
  if (isBlank(url)) return target.type === "iframe" && standing.given(targetId)
  if (target.type === "iframe" && (target.parentId === undefined || !standing.given(target.parentId))) return false
  if (url === "about:srcdoc") return target.type === "iframe"
  return opensAllowed(url) || url.startsWith("chrome-error:")
}

/**
 * Whether `givable` judges a target by who opened it: every page, at any URL,
 * since a URL shows nothing of whose page it is.
 */
const judgedByOpener = (target: { readonly type: string }) => target.type === "page"

/**
 * What the client has, which `givable` judges a target by: the targets it
 * was given, those it opened itself, and the pop-ups whose opener frame was
 * shown to be the client's as they were set up, by the opener page's frame
 * tree and the storage keys of the two documents.
 */
interface Standing {
  readonly given: (targetId: string) => boolean
  readonly made: (targetId: string) => boolean
  readonly openerShown: (targetId: string) => boolean
}

/**
 * Whether a target attached below one of the client's channels, but its
 * browser channel, may become the client's once the browser names its URL:
 * a frame or worker of its BrowserContext with none yet.
 */
const unnamedYet = (target: { readonly type: string; readonly url: string }) =>
  clientTypes.has(target.type) && target.type !== "page" && target.url === ""

/**
 * The parameters of a command that sets where downloads go, `downloadCommands`,
 * as `serve` sends it: denying downloads where it asks to save them, never
 * naming a folder, and, for `Browser.setDownloadBehavior`, with its events
 * off. The browser tells a browser channel that turns them on of every
 * download of the browser, whatever its BrowserContext, the file it was saved
 * as included.
 */
const notSaving = (method: string, params: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
  const { downloadPath: _named, ...rest } = params
  const behavior = rest["behavior"] === "allow" || rest["behavior"] === "allowAndName" ? { behavior: "deny" } : {}
  return { ...rest, ...behavior, ...(method === "Browser.setDownloadBehavior" ? { eventsEnabled: false } : {}) }
}

/** A message's channel, as the protocol names it: none for the browser's. */
const channelOf = (cdpSessionId: CdpSessionId | undefined) =>
  cdpSessionId === undefined ? {} : { sessionId: cdpSessionId }

/** Why a message is refused, with the browser's code for it. */
const refusal = (message: string, code = serverError): ForwardedRefusal => ({ code, message })

/** What `serve` does with a client's command. */
type Ruling =
  /**
   * Sends it on, its parameters as given here, with what `serve` reads of its
   * answer; and, for an attachment on the browser's channel, the target it
   * attaches.
   */
  | {
    readonly _tag: "Forward"
    readonly params: Readonly<Record<string, unknown>> | undefined
    readonly read?: (result: unknown) => unknown
    readonly attaches?: string
  }
  | { readonly _tag: "Answer"; readonly result: object }
  | { readonly _tag: "Refuse"; readonly refusal: ForwardedRefusal }
  /** `Target.setAutoAttach` on the browser's channel, which `serve` carries out itself. */
  | { readonly _tag: "AutoAttach"; readonly settings: typeof AutoAttachSettings.Type }

const passOn = (params: Readonly<Record<string, unknown>> | undefined, read?: (result: unknown) => unknown) =>
  ({ _tag: "Forward", params, ...(read === undefined ? {} : { read }) }) as const satisfies Ruling
/** The ruling that refuses a command with `given`. */
const refuse = (given: ForwardedRefusal): Ruling => ({ _tag: "Refuse", refusal: given })

// Why a command that reaches past the client's own BrowserContext and its targets is refused.
const reachesPast = (method: string) =>
  refuse(commandRefusal(method, "this connection reaches only its own browser context and its targets"))

/**
 * Serves `client`, a DevTools client outside the driver, as if it were
 * connected to a browser whose one BrowserContext is `browserContext`, until
 * it disconnects, through the driver's own connection to the browser: it
 * reaches that BrowserContext's targets and nothing else of the browser, and
 * none of the driver's own channels.
 *
 * What it reaches:
 *
 * - **A browser channel of its own.** What the client sends without a
 *   channel goes on a channel to the browser target that this makes for it
 *   (`Target.attachToBrowserTarget`), so that the driver's own following of
 *   targets is never changed by the client's. It is closed, and with it every
 *   channel the client opened below it, as the client is served no more. A
 *   browser channel the browser makes only after `serve` stopped waiting for
 *   it is closed as soon as it is made (`acquireMade`).
 * - **Its own targets.** A target is the client's once `serve` has given it
 *   to the client: through `follow`, as each of the BrowserContext's pages
 *   and workers is set up, and each frame whose URL the browser named as it
 *   attached it; in the answers and events of the browser that name it as
 *   the BrowserContext's; as a frame or worker attached below one of its
 *   channels, once the browser names its URL (`unnamed`); and as the page
 *   `Target.createTarget` made, at the URL it was opened at. Each is judged
 *   as the browser describes it (`judge`, by `givable`), so that a target of
 *   the browser's own, such as the PDF viewer's frame or print preview, is
 *   none of the client's, though the browser opens it in the BrowserContext.
 *   A page is the client's, at any URL, since a URL shows nothing of whose a
 *   page is, when the client opened it, it was given to the client as
 *   `serve` started (`ServeOptions.pages`), the client has it already, or the
 *   frame that opened it is the client's: the opener page's own frame, a frame
 *   target the client was given, or a frame in the frame tree of an opener
 *   page `follow` set up, as the driver's own channel reads it as the pop-up
 *   is set up, whose document has the storage key the pop-up's own document
 *   took from it, a web page's. A pop-up is judged by who opened it as it
 *   opens, and only then: one whose opener frame is not shown to be the
 *   client's is never given, at any URL, then or later. So are, besides one a
 *   page not the client's opened, one whose opener frame the browser does not
 *   name and a page no one is shown to have opened, one a frame opened that
 *   shares the process of a frame target, as a frame of its own site inside a
 *   frame of another site; one a frame of a page open before `serve` opened;
 *   and one a frame of the page's own process opened without an opener, as a
 *   link with `target="_blank"` in a frame of the page's own site opens one,
 *   whose first document has an origin of its own that no storage key
 *   serializes. A page the client has keeps the empty page. A target the
 *   client has is judged again each time the browser describes it, and once
 *   it is somewhere the client may not have it, as a page a web page or its
 *   history took to a page of the browser's own, it is taken from the client:
 *   the client is told each of its channels to it closed, and its id is
 *   refused from then on, as is the id of one first seen at such a page
 *   (`revoke`). What the client set up there, a script for every new document
 *   among it, runs where the target went before `serve` reads the browser's
 *   description of it. A command that names any other target, by `targetId`,
 *   or another BrowserContext, by `browserContextId`, is refused, whatever
 *   the id holds; one of the commands that act on the BrowserContext the
 *   browser takes for its default one when they name none is given the
 *   client's (`contextCommands`). A channel the client did not open, or that
 *   has ended, is refused as the browser refuses one it no longer has.
 * - **What it may send.** On a target's channel, the domains of
 *   `targetDomains`, but `refusedCommands`; on the browser's, the commands of
 *   `browserCommands` alone; and of `Browser`, `IO`, `Storage` and `Target`,
 *   those commands on either. The window and stream commands take only
 *   windows and streams the browser gave the client. No command opens or
 *   loads a file or a page of the browser's own (`opensAllowed`), drops a
 *   file by its path (`refusalByParameters`), or chooses where downloads go
 *   (`downloadCommands`), so that no client names or chooses a file or
 *   folder of the machine, and a download it lets through goes only to the
 *   browser's own folder; none reads the clipboard, which every
 *   BrowserContext of the browser shares, its X selection on Linux included:
 *   no clipboard permission, paste key or middle click; and none grants a
 *   permission that reaches the machine (`grantablePermissions`). A channel
 *   is opened only with `flatten`, so that `serve` reads every command a
 *   target is sent.
 * - **What it is sent.** Every event of its channels, but those that tell of
 *   targets that are not its own, which it is never told of, and the
 *   `Browser` domain's download events, which tell a browser channel of
 *   every BrowserContext's downloads and of the files they were saved as.
 *   Its own pages' downloads may still reach it on their channels, through
 *   the `Page` domain's deprecated events, which name no file. A frame or
 *   worker the browser attaches below one of its channels, but its browser
 *   channel, before it names its URL, as it attaches every frame in a
 *   process of its own, is run, and told of as attached once the browser
 *   names a URL the client may have, after its first document has begun, so
 *   that what the client sets up for every new document does not reach that
 *   one; otherwise it is let go unseen (`unnamed`). An event of its channels
 *   too long for the connection to read ends the client's connection, and no
 *   other channel's.
 *
 * The browser's own following of targets, auto-attach on its channel, is
 * `serve`'s: on the browser's channel it attaches the client to the
 * BrowserContext's pages, each as `follow` sets it up, before it runs where
 * the browser holds it, and when `waitForDebuggerOnStart` asks, holds it
 * until the client sends it `Runtime.runIfWaitingForDebugger`, which, as the
 * browser's own auto-attach does, waits as long as the client takes, until
 * the page or its BrowserContext closes. The answer to the
 * `Target.createTarget` that opened such a page comes after the client is
 * told of its attachment, as the browser's own auto-attach orders them, and
 * a client such as Playwright counts on, or within a command's usual time:
 * what it waits for, the browser beginning the page's set-up and attaching
 * the page for the client, is the browser's alone, which no page can hold.
 * Every set-up for the client ends once it is served no more. The browser
 * holds a pop-up before it loads, but not a page that `Target.createTarget` opens
 * at a URL, which loads meanwhile, as with the browser's own auto-attach: a
 * client that sets such a page up before its first script runs opens it at
 * the empty page, as Playwright does, and navigates it after. Pages already
 * open are attached unheld; turning auto-attach off, or giving it a filter
 * that takes no page, lets every page it held run, and closes the channels
 * it opened, those still being opened included. One that no longer waits for
 * the debugger lets the pages still being attached run, and tells the client
 * so; a page it was told waits keeps waiting for it. Its filter is read for
 * pages alone, the only targets `serve` attaches there: a client attaches to
 * its pages' frames and workers on their own channels, as a browser's own
 * auto-attach does, and to none of the BrowserContext's service or shared
 * workers at the browser's level, nor to a tab. A filter that takes tabs and
 * leaves pages out, as Puppeteer's does, is auto-attach off, and
 * `Target.createTarget` with `forTab` is refused. On a target's channel,
 * auto-attach is the browser's.
 *
 * A message that is no command, and every refused command, is answered with
 * the browser's codes for such an answer. It ends once `client.messages`
 * ends, and fails once the client can be served no more: with
 * `ClientConnectionEnded` when the client alone is done, as when the browser
 * sends it an event too long to read or `client.send` throws, which ends
 * nothing of the browser's; and with a `CdpError` from the browser:
 * `CdpConnectionClosed` once the browser can no longer be reached,
 * `CdpTargetGone` should it close the client's browser channel, and whatever
 * error making that channel, following the BrowserContext, or a command
 * `serve` sends itself for the client's auto-attach fails with. Either way,
 * it closes the client's channels as it ends, lets go of every page it held
 * for the client, and sends the client nothing more.
 */
export const serve = Effect.fn("ConfinedClient.serve")(
  function*(
    browserContext: BrowserContext,
    follow: Follow,
    client: Client,
    serveOptions: ServeOptions = {}
  ) {
    const { connection, id: ownContext } = browserContext
    const run = yield* FiberSet.makeRuntime()

    // The client's own targets, by id.
    const ownTargets = new Set<string>()
    // The pages the client opened itself, by `Target.createTarget`.
    const madeByClient = new Set<string>()
    /**
     * The client's `Target.createTarget` commands the browser has not
     * answered yet, and what is done as it answers the next: the browser
     * reports such a page attached before it answers, so its set-up may have
     * to wait for the answer to learn whether the client opened it.
     */
    const openings = {
      inFlight: 0,
      next: Deferred.makeUnsafe<void>(),
      answered() {
        openings.inFlight -= 1
        const answered = openings.next
        openings.next = Deferred.makeUnsafe<void>()
        Deferred.doneUnsafe(answered, Exit.void)
      }
    }
    // The driver's own channel to each page of the BrowserContext, from `follow`'s set-up of it until it has gone,
    // which reads the frame tree of a pop-up's opener page.
    const followedPages = new Map<string, Target>()
    // The pop-ups whose opener frame, which is no target, was shown to be the client's as they were set up, by the
    // opener page's frame tree and the storage keys of the two documents (`Standing.openerShown`).
    const openersShown = new Set<string>()
    /** The ids of the frames in `target`'s frame tree, as the driver's own channel reads it: none should it give none. */
    const frameIdsOf = Effect.fn("ConfinedClient.frameIdsOf")(function*(target: Target) {
      const read = yield* readDeciding(
        target,
        "Page.getFrameTree",
        target.send("Page.getFrameTree", {}, setUpCommand),
        decodeFrameTree
      )
      const ids = new Set<string>()
      const walk = (tree: FrameTree) => {
        ids.add(tree.frame.id)
        for (const child of tree.childFrames ?? []) walk(child)
      }
      if (Option.isSome(read)) walk(read.value.frameTree)
      return ids
    })
    /**
     * The storage key of the document in the frame `frameId` of `target`, as
     * the browser keeps it, from the origin the document has, an inherited
     * one included, on the driver's own channel: none should it give none.
     */
    const storageKeyOf = Effect.fn("ConfinedClient.storageKeyOf")(function*(target: Target, frameId: string) {
      const read = yield* readDeciding(
        target,
        "Storage.getStorageKey",
        target.send("Storage.getStorageKey", { frameId }, setUpCommand),
        decodeStorageKey
      )
      return Option.map(read, ({ storageKey }) => storageKey)
    })
    // The targets never to give the client, whatever they load after: each seen where the client may not have it,
    // at a known URL other than the empty page, but a frame refused for its parent alone, whose parent the browser
    // names, and each taken from it, since their history holds where they were.
    const neverGiven = new Set<string>()
    // The pages refused only as not yet shown to be the client's, at the empty page or at a URL the client may have:
    // a pop-up whose opener frame is not shown, and a page, at any URL, that the client may be opening. Never given
    // after but by `follow`'s set-up, which judges each once more as it opens, or as the client's answer to
    // `Target.createTarget` shows it opened the page.
    const notYetShown = new Set<string>()
    // The channels taken from the client that the browser has not yet reported closed: still observed, so that an
    // event too long to read on one ends nothing, and their events dropped.
    const revokedChannels = new Set<CdpSessionId>()
    // The windows and streams the browser gave the client.
    const ownWindows = new Set<number>()
    const ownStreams = new Set<string>()
    // Each channel the client opened, below the browser's channel of its own (`undefined`) or one of its targets', and
    // the target it reaches.
    const channels = new Map<CdpSessionId, CdpSessionId | undefined>()
    const channelTargets = new Map<CdpSessionId, string>()
    // `serve`'s own auto-attach on the browser's channel, while it is on, and the channel it opened to each target.
    let autoAttach: { readonly waits: boolean } | undefined
    const autoAttached = new Map<string, CdpSessionId>()
    /**
     * The attachment in progress on the client's browser channel of each
     * target, at most one a target, so that the attachment the browser reports
     * next for it is that one's: the client's own, or `serve`'s, with the
     * hold, if any, of the page it holds for the client until the client lets
     * it run, and whether the client turned its auto-attach off since, which
     * none of `serve`'s attachments outlives. Done once the attachment has
     * ended, its channel closed again for one the client turned off.
     */
    interface Attaching {
      readonly auto:
        | { readonly hold: Deferred.Deferred<void> | undefined; readonly turnedOff: Deferred.Deferred<void> }
        | undefined
      readonly done: Deferred.Deferred<void>
    }
    const attaching = new Map<string, Attaching>()
    /**
     * Waits for the attachment of `targetId` in progress on the client's
     * browser channel, if any, to end. Another may begin as it does, so a
     * caller waits while `attaching` holds one, and begins its own in the
     * step that last found none.
     */
    const attachmentEnded = (targetId: string): Effect.Effect<void> => {
      const current = attaching.get(targetId)
      return current === undefined ? Effect.void : Deferred.await(current.done)
    }
    /**
     * Begins an attachment of `targetId` on the client's browser channel,
     * `serve`'s when `auto` is given and the client's own otherwise, where
     * none is in progress: how it ends, which must be called once the browser
     * has answered or the attachment is given up.
     */
    const beginAttachment = (targetId: string, auto: Attaching["auto"]) => {
      const attachment: Attaching = { auto, done: Deferred.makeUnsafe<void>() }
      attaching.set(targetId, attachment)
      return () => {
        if (attaching.get(targetId) === attachment) attaching.delete(targetId)
        Deferred.doneUnsafe(attachment.done, Exit.void)
      }
    }
    const holds = new Map<CdpSessionId, Deferred.Deferred<void>>()
    /**
     * The frames and workers the browser attached below the client's
     * channels, but its browser channel, with no URL yet (`unnamedYet`), by
     * id, with their channel, the channel they were attached on, and the
     * attachment's parameters: run, and kept from the client until the
     * browser names their URL. Then each is the client's, told of as
     * attached then, or the browser's own, let go.
     */
    const unnamed = new Map<
      string,
      { readonly sessionId: CdpSessionId; readonly parent: CdpSessionId; readonly params: Record<string, unknown> }
    >()
    /**
     * The answers to `Target.createTarget` that wait for the client to be
     * told of the page's attachment, by the page's id, each with what is done
     * once it is sent: the browser's own auto-attach reports a page it opens
     * attached before it answers, which a client such as Playwright counts on,
     * while `serve` attaches the page for the client only as it is set up,
     * after. Each is sent once the attachment is told or has ended, once the
     * client turns auto-attach off, or past a command's usual time to answer:
     * the attachment waits only on the browser, to begin the page's set-up
     * and to attach it, which no page can hold.
     */
    const heldAnswers = new Map<string, { readonly send: () => void; readonly sent: Deferred.Deferred<void> }>()
    const sendHeldAnswer = (targetId: string) => {
      const held = heldAnswers.get(targetId)
      if (held === undefined) return
      heldAnswers.delete(targetId)
      Deferred.doneUnsafe(held.sent, Exit.void)
      held.send()
    }
    // Why the client can be served no more though the browser can, once it cannot.
    const clientEnded = Deferred.makeUnsafe<never, ClientConnectionEnded>()
    const endClient = (reason: string) =>
      Deferred.doneUnsafe(clientEnded, Exit.fail(new ClientConnectionEnded({ reason })))

    // Done as the client is served no more: every page being set up for it then runs, without it, rather than
    // wait for a client that is gone or be closed for an attachment of the client's cut short, and it is sent
    // nothing more, though its channels are still observed until the browser has closed them.
    const stopped = Deferred.makeUnsafe<void>()
    // A client that cannot take a message ends its own connection, in the connection's reading step, and no other.
    // What it threw is not read, which could itself throw there.
    const send = (message: object) => {
      if (Deferred.isDoneUnsafe(clientEnded) || Deferred.isDoneUnsafe(stopped)) return
      try {
        client.send(JSON.stringify(message))
      } catch {
        endClient("The client's connection could not take a message")
      }
    }

    const { sessionId: browserChannelId } = yield* acquireMade(
      "Target.attachToBrowserTarget",
      (method, options) => connection.send(method, {}, options),
      ({ sessionId }) => Effect.ignore(connection.send("Target.detachFromTarget", { sessionId }))
    )
    const browserChannel = connection.attached(browserChannelId)
    // The pages it is given as it starts (`ServeOptions.pages`), as the browser lists them in its BrowserContext, each
    // judged by its URL as a page the client has: one at a page of the browser's own is not given, then or after.
    const givenPages = new Set(serveOptions.pages ?? [])
    const asGiven: Standing = {
      given: (targetId) => givenPages.has(targetId),
      made: () => false,
      openerShown: () => false
    }
    // The browser's every target is read only for a page given, which none of the Engine's callers gives.
    const openAtStart = givenPages.size === 0 ? [] : (yield* connection.send("Target.getTargets")).targetInfos
    for (const info of openAtStart) {
      if (info.type !== "page" || info.browserContextId !== ownContext || !givenPages.has(info.targetId)) continue
      if (givable(info, asGiven)) ownTargets.add(info.targetId)
      else if (!isBlank(info.url)) neverGiven.add(info.targetId)
    }
    // The client's name for a channel: none for the browser's of its own.
    const forClient = (cdpSessionId: CdpSessionId | undefined) =>
      cdpSessionId === browserChannelId ? undefined : cdpSessionId

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Deferred.doneUnsafe(stopped, Exit.void)
        for (const hold of holds.values()) Deferred.doneUnsafe(hold, Exit.void)
        for (const { auto } of attaching.values()) {
          if (auto?.hold !== undefined) Deferred.doneUnsafe(auto.hold, Exit.void)
        }
      })
    )

    /** A channel and every channel opened below it. */
    const below = (cdpSessionId: CdpSessionId): ReadonlyArray<CdpSessionId> => [
      cdpSessionId,
      ...[...channels].filter(([, parent]) => parent === cdpSessionId).flatMap(([child]) => below(child))
    ]

    /** Forgets a channel that ended, with those below it, and lets go of what it held. */
    const ended = (cdpSessionId: CdpSessionId) => {
      for (const channel of below(cdpSessionId)) {
        // The frames kept below it; a kept frame's own channel, never among the client's, goes in the detach's case.
        for (const [targetId, kept] of unnamed) if (kept.parent === channel) unnamed.delete(targetId)
        channels.delete(channel)
        channelTargets.delete(channel)
        const hold = holds.get(channel)
        holds.delete(channel)
        if (hold !== undefined) Deferred.doneUnsafe(hold, Exit.void)
        for (const [targetId, attached] of autoAttached) if (attached === channel) autoAttached.delete(targetId)
      }
    }

    /**
     * A target attached on one of the client's channels that is not its own,
     * which none of `serve`'s own commands asks for: let run, and its channel
     * closed, unseen by the client, so that it is not held for it.
     */
    const release = Effect.fn("ConfinedClient.release")(function*(
      parent: CdpSessionId,
      cdpSessionId: CdpSessionId,
      info: typeof TargetInfo.Type
    ) {
      yield* Effect.ignore(connection.attached(cdpSessionId).send("Runtime.runIfWaitingForDebugger"))
      yield* Effect.ignore(connection.attached(parent).send("Target.detachFromTarget", { sessionId: cdpSessionId }))
      // One of the browser's own in the client's BrowserContext, as the PDF viewer's frame, is expected; one of
      // another BrowserContext is not.
      const log = info.browserContextId === ownContext ? Effect.logDebug : Effect.logWarning
      yield* log("A target not given to a client, attached below one of its channels, was let go").pipe(
        Effect.annotateLogs({ targetId: info.targetId, targetType: info.type })
      )
    })

    /**
     * Takes a target from the client that it may have no more, as a page of
     * its own that a web page in it or its history took to a page of the
     * browser's own: the client is told each of its channels to it closed,
     * and its id is refused from then on. Each channel is observed until the
     * browser reports it closed, its events dropped (`revokedChannels`).
     */
    const revoke = (targetId: string) => {
      if (!ownTargets.delete(targetId)) return
      for (const [channel, target] of channelTargets) {
        if (target !== targetId || !channels.has(channel)) continue
        const parent = channels.get(channel)
        const closing = below(channel)
        for (const closed of closing.toReversed()) {
          send({
            method: "Target.detachedFromTarget",
            params: { sessionId: closed, targetId: channelTargets.get(closed) ?? targetId },
            ...channelOf(closed === channel ? parent : channels.get(closed))
          })
        }
        ended(channel)
        for (const closed of closing) revokedChannels.add(closed)
        run(Effect.ignore(
          connection.attached(parent ?? browserChannelId).send("Target.detachFromTarget", { sessionId: channel })
        ))
      }
      run(
        Effect.logWarning("A target given to a client was taken from it, as it went where the client may not").pipe(
          Effect.annotateLogs({ targetId })
        )
      )
    }
    const standing: Standing = {
      given: (targetId) => ownTargets.has(targetId),
      made: (targetId) => madeByClient.has(targetId),
      openerShown: (targetId) => openersShown.has(targetId)
    }
    /**
     * Judges a target of the client's BrowserContext as the browser
     * describes it, and acts on it: one `givable` takes is the client's; one
     * the client had that it no longer takes is taken from it (`revoke`). It
     * returns whether the target is the client's then. One taken, and one at
     * a known URL other than the empty page that `givable` refuses even with
     * the target shown to be the client's and its parent given, are never
     * given after (`neverGiven`), whatever they load: a frame refused for its
     * parent alone, whose parent the browser names, may be given once its
     * parent is the client's, and one whose parent it does not name is not.
     * A page refused only as not yet shown to be the client's is given after
     * only by `follow`'s set-up, or as the client is shown to have opened it
     * (`notYetShown`): a pop-up is given as it opens, or never.
     */
    const judge = (info: typeof TargetInfo.Type) => {
      const { targetId } = info
      if (info.browserContextId !== ownContext || neverGiven.has(targetId)) return false
      const waiting = notYetShown.has(targetId)
      if (!waiting && givable(info, standing)) {
        ownTargets.add(targetId)
        return true
      }
      // `givable` asked again as if the target were shown to be the client's, opened by it, its opener frame shown
      // and its parent given: whether it is refused only as not yet shown, or for its parent alone, or by its URL.
      const shown: Standing = {
        given: (given) => given === info.parentId || standing.given(given),
        made: (made) => made === targetId || standing.made(made),
        openerShown: (opened) => opened === targetId || standing.openerShown(opened)
      }
      if (ownTargets.has(targetId)) neverGiven.add(targetId)
      else if (givable(info, shown)) {
        if (waiting || judgedByOpener(info)) notYetShown.add(targetId)
      } else if (!isBlank(info.url)) {
        notYetShown.delete(targetId)
        neverGiven.add(targetId)
      }
      revoke(targetId)
      return false
    }

    // Each event of the client's channels, as the connection reads it.
    const onEvent = (event: ForwardedEvent) => {
      const channel = event.cdpSessionId
      // An event of a channel taken from the client, which it is told nothing of, but the browser's report that a
      // channel below it closed.
      if (channel !== undefined && revokedChannels.has(channel) && event.method !== "Target.detachedFromTarget") return
      const tell = (params: unknown) => send({ method: event.method, params, ...channelOf(forClient(channel)) })
      switch (event.method) {
        case "Target.attachedToTarget": {
          const attached = decodeAttached(event.params)
          if (Option.isNone(attached) || channel === undefined) return
          const { sessionId, targetInfo, waitingForDebugger } = attached.value
          if (!judge(targetInfo)) {
            const params = decodeWhole(event.params)
            if (
              channel !== browserChannelId && targetInfo.browserContextId === ownContext && unnamedYet(targetInfo)
              && Option.isSome(params)
            ) {
              unnamed.set(targetInfo.targetId, { sessionId, parent: channel, params: params.value })
              if (waitingForDebugger) {
                run(Effect.ignore(connection.attached(sessionId).send("Runtime.runIfWaitingForDebugger")))
              }
              return
            }
            run(release(channel, sessionId, targetInfo))
            return
          }
          channels.set(sessionId, channel === browserChannelId ? undefined : channel)
          channelTargets.set(sessionId, targetInfo.targetId)
          // A page `serve` is attaching: the one attachment of it in progress on the client's browser channel.
          let holding = false
          const auto = channel === browserChannelId ? attaching.get(targetInfo.targetId)?.auto : undefined
          if (auto !== undefined) {
            // One the client turned auto-attach off for meanwhile is recorded too: its attachment closes its
            // channel once the browser answers, and the browser reports the channel closed before it answers that,
            // which removes the record (`ended`) before any later attachment of the page looks for it.
            autoAttached.set(targetInfo.targetId, sessionId)
            // Held still, unless the client has since asked not to wait, or turned auto-attach off, which let go of it.
            if (auto.hold !== undefined && !Deferred.isDoneUnsafe(auto.hold)) {
              holds.set(sessionId, auto.hold)
              holding = true
            }
          }
          tell({
            ...Option.getOrElse(decodeWhole(event.params), () => ({})),
            ...(holding ? { waitingForDebugger: true } : {})
          })
          if (auto !== undefined) sendHeldAnswer(targetInfo.targetId)
          return
        }
        case "Target.detachedFromTarget": {
          const detached = decodeDetached(event.params)
          if (Option.isNone(detached)) return
          // The browser's report that a channel taken from the client closed, which the client was told of already, or
          // one below such a channel.
          if (revokedChannels.delete(detached.value.sessionId)) return
          if (channel !== undefined && revokedChannels.has(channel)) return
          for (const [targetId, kept] of unnamed) {
            if (kept.sessionId === detached.value.sessionId) unnamed.delete(targetId)
          }
          if (!channels.has(detached.value.sessionId)) return
          ended(detached.value.sessionId)
          tell(event.params)
          return
        }
        case "Target.targetCreated":
        case "Target.targetInfoChanged": {
          const info = decodeTargetEvent(event.params)
          if (Option.isNone(info)) return
          const kept = unnamed.get(info.value.targetInfo.targetId)
          if (kept !== undefined) {
            if (info.value.targetInfo.url === "") return
            unnamed.delete(info.value.targetInfo.targetId)
            const whole = decodeWholeTarget(event.params)
            if (!judge(info.value.targetInfo) || Option.isNone(whole)) {
              run(release(kept.parent, kept.sessionId, info.value.targetInfo))
              return
            }
            // Told of as attached now, as it is, running.
            channels.set(kept.sessionId, kept.parent)
            channelTargets.set(kept.sessionId, info.value.targetInfo.targetId)
            send({
              method: "Target.attachedToTarget",
              params: { ...kept.params, targetInfo: whole.value.targetInfo, waitingForDebugger: false },
              ...channelOf(forClient(kept.parent))
            })
            return
          }
          if (judge(info.value.targetInfo)) tell(event.params)
          return
        }
        case "Target.targetDestroyed":
        case "Target.targetCrashed": {
          const target = decodeTargetId(event.params)
          if (Option.isSome(target) && event.method === "Target.targetDestroyed") unnamed.delete(target.value.targetId)
          if (Option.isSome(target) && ownTargets.has(target.value.targetId)) tell(event.params)
          return
        }
        // The channels of the deprecated form that wraps a target's messages in the browser's, which no channel
        // `serve` opens uses.
        case "Target.receivedMessageFromTarget":
          return
        // The browser's downloads, which a browser channel is told of whatever their BrowserContext: off on the
        // client's (`notSaving`), and dropped should any come.
        case "Browser.downloadWillBegin":
        case "Browser.downloadProgress":
          return
        default:
          tell(event.params)
      }
    }
    // In a scope of its own, closed once the browser has closed the client's browser channel, after the client
    // is served no more: an event already on its way then, even one too long to read, is still the client's.
    // The close is in place before the observer is, so that no interruption between them leaves it observing.
    const observing = yield* Effect.acquireRelease(
      Scope.make(),
      (scope) =>
        Effect.asVoid(
          Effect.forkDetach(
            Effect.andThen(
              Effect.ignore(browserChannel.ended("serving a DevTools client")),
              Scope.close(scope, Exit.void)
            )
          )
        )
    )
    yield* connection.observeEvery(
      (channel) =>
        channel === browserChannelId ||
        (channel !== undefined && (channels.has(channel) || revokedChannels.has(channel))),
      onEvent,
      (lost) => {
        // One on a channel taken from the client is none of the client's.
        if (revokedChannels.has(lost.cdpSessionId)) return
        endClient(
          `The browser sent the client an event${lost.method === undefined ? "" : ` (${lost.method})`} of `
            + `${lost.bytes} bytes, longer than the ${lost.maxBytes} the connection reads of one`
        )
      }
    ).pipe(Scope.provide(observing))

    /**
     * What `serve` reads of the answer to `method`: the targets, windows and
     * streams it gives the client. `openedAt` is the URL the command opens,
     * at which the page `Target.createTarget` makes is given.
     */
    const readAnswer = (method: string, openedAt: string | undefined) => (result: unknown): unknown => {
      switch (method) {
        case "Target.createTarget":
          // A page the client opened itself, at the URL it was opened at, which `rule` checked as it opened it, as
          // every target is given.
          Option.map(decodeTargetId(result), ({ targetId }) => {
            madeByClient.add(targetId)
            // Shown to be the client's now, though the browser may have told its discovery of the page first.
            notYetShown.delete(targetId)
            judge({ targetId, type: "page", url: openedAt ?? "", browserContextId: ownContext })
          })
          return result
        case "Target.getTargets":
          return Option.match(decodeTargetInfos(result), {
            onNone: () => ({ targetInfos: [] }),
            onSome: ({ targetInfos }) => ({
              targetInfos: targetInfos.filter((info) =>
                Option.match(decodeTargetInfo(info), {
                  onNone: () => false,
                  onSome: judge
                })
              )
            })
          })
        case "Target.getTargetInfo":
          Option.map(decodeTargetEvent(result), ({ targetInfo }) => judge(targetInfo))
          return result
        case "Browser.getWindowForTarget":
          Option.map(decodeWindow(result), ({ windowId }) => ownWindows.add(windowId))
          return result
        case "IO.resolveBlob":
          Option.map(decodeBlob(result), ({ uuid }) => ownStreams.add(`blob:${uuid}`))
          return result
        case "Network.loadNetworkResource":
          Option.map(decodeResourceStream(result), ({ resource }) => ownStreams.add(resource.stream))
          return result
        default:
          // A stream any command gives, as `Page.printToPDF` and `Fetch.takeResponseBodyAsStream` do.
          Option.map(decodeStream(result), ({ stream }) => ownStreams.add(stream))
          return result
      }
    }

    /** What `serve` does with `command`, on the browser's channel of the client's own or a target's. */
    const rule = (command: ClientCommand, onBrowser: boolean): Ruling => {
      const { method } = command
      const params = command.params ?? {}
      const domain = method.slice(0, method.indexOf("."))
      if (onBrowser ? !browserCommands.has(method) : !targetDomains.has(domain)) return reachesPast(method)
      if (limitedDomains.has(domain) && !browserCommands.has(method)) return reachesPast(method)
      const why = refusedCommands.get(method)
      if (why !== undefined) return refuse(commandRefusal(method, why))
      const byParameters = refusalByParameters(method, params)
      if (byParameters !== undefined) return refuse(byParameters)
      // What a command names, read as the protocol types it in the domains that name a BrowserContext, a target,
      // a window or a stream, and in the commands that open or load a URL: a channel only in `Target`'s.
      const decoded: Option.Option<typeof Naming.Type> = namingDomains.has(domain) || openingCommands.has(method)
        ? (domain === "Target" ? decodeNaming(params) : decodeNamingWithoutChannel(params))
        : Option.some({})
      if (Option.isNone(decoded)) {
        return refuse(refusal(
          `${method} names what it reaches with a parameter of another type than the protocol's`,
          invalidParams
        ))
      }
      // Each id it names must be one the browser gave the client.
      const { browserContextId, flatten, handle, sessionId, targetId, url, windowId } = decoded.value
      if (browserContextId !== undefined && browserContextId !== ownContext) {
        return refuse(refusal(`${method} names another browser context: this connection reaches only its own`))
      }
      if (targetId !== undefined && !ownTargets.has(targetId)) {
        return refuse(refusal(`${method} names a target this connection was not given: it reaches only its own`))
      }
      if (sessionId !== undefined && !channels.has(sessionId)) return refuse(channelGone)
      if (windowCommands.has(method) && (windowId === undefined || !ownWindows.has(windowId))) {
        return refuse(refusal(`${method} names a window this connection was not given`))
      }
      if ((method === "IO.read" || method === "IO.close") && (handle === undefined || !ownStreams.has(handle))) {
        return refuse(refusal(`${method} names a stream this connection was not given`))
      }
      if (openingCommands.has(method) && !opensAllowed(url ?? "")) {
        return refuse(refusal(`${method} opens or loads only web pages, data, a web page's blobs and about:blank here`))
      }
      switch (method) {
        case "Target.getBrowserContexts":
          // The client's BrowserContext is its browser's default one, which the browser never lists.
          return { _tag: "Answer", result: { browserContextIds: [] } }
        case "Target.attachToTarget":
          if (flatten !== true) return refuse(refusal(`${method} attaches only with flatten: true here`))
          // On the browser's channel, one attachment of a target at a time (`attaching`).
          if (onBrowser && targetId !== undefined) return { ...passOn(command.params), attaches: targetId }
          break
        case "Target.detachFromTarget":
          // The deprecated form, which names a target rather than the channel to close.
          if (sessionId === undefined) {
            return refuse(refusal(`${method} takes the sessionId of the channel to close here`))
          }
          break
        case "Target.setAutoAttach": {
          const settings = decodeAutoAttach(params)
          if (Option.isNone(settings)) {
            return refuse(refusal(`${method} takes autoAttach and waitForDebuggerOnStart`, invalidParams))
          }
          if (settings.value.flatten !== true) return refuse(refusal(`${method} attaches only with flatten: true here`))
          if (onBrowser) return { _tag: "AutoAttach", settings: settings.value }
          break
        }
        case "Target.getTargetInfo":
          // One that names no target describes the channel's own: on the browser's channel, the browser target,
          // which belongs to no BrowserContext and holds nothing of any, as a client such as Playwright reads it
          // as it connects. It gives the client no target it may reach: the browser target is none of its own.
          break
        case "IO.close":
          return passOn(command.params, (result) => {
            if (handle !== undefined) ownStreams.delete(handle)
            return result
          })
      }
      const named = contextCommands.has(method) && browserContextId === undefined
        ? { ...params, browserContextId: ownContext }
        : command.params
      return passOn(downloadCommands.has(method) ? notSaving(method, named ?? {}) : named, readAnswer(method, url))
    }

    /**
     * Attaches the client to the page `targetId` on its browser channel, as the
     * browser's own auto-attach would, holding it, when `held`, until the
     * client lets it run. A page that has gone, or that the browser will not
     * attach, is left to run unattached, and the client can still find it.
     */
    const attachClient = Effect.fn("ConfinedClient.attachClient")(function*(targetId: string, held: boolean) {
      const auto = { hold: held ? Deferred.makeUnsafe<void>() : undefined, turnedOff: Deferred.makeUnsafe<void>() }
      while (attaching.has(targetId)) yield* attachmentEnded(targetId)
      // Checked, begun and started in one step: not if attached meanwhile, or the client's auto-attach turned off.
      if (autoAttached.has(targetId) || autoAttach === undefined) return
      const end = beginAttachment(targetId, auto)
      // On a fiber of `serve`'s, so that the client's turning auto-attach off lets the page run at once, before
      // the browser has attached it; its channel, once it has, is then closed.
      const inProgress = run(
        browserChannel.send("Target.attachToTarget", { targetId, flatten: true }).pipe(
          Effect.map(({ sessionId }): CdpSessionId | undefined => sessionId),
          Effect.catchTag("CdpProtocolError", (error) =>
            Effect.as(
              Effect.logWarning("A page of a client's browser context could not be attached for it").pipe(
                Effect.annotateLogs({ targetId, reason: error.message })
              ),
              undefined
            )),
          Effect.tap((sessionId) =>
            sessionId !== undefined && Deferred.isDoneUnsafe(auto.turnedOff)
              ? Effect.ignore(browserChannel.send("Target.detachFromTarget", { sessionId }))
              : Effect.void
          ),
          // The answer that opened the page, should it wait still, as when the browser would not attach it.
          Effect.ensuring(Effect.sync(() => {
            end()
            sendHeldAnswer(targetId)
          }))
        )
      )
      yield* Effect.gen(function*() {
        const sessionId = yield* Fiber.join(inProgress)
        if (sessionId !== undefined && auto.hold !== undefined) yield* Deferred.await(auto.hold)
      }).pipe(
        Effect.raceFirst(Deferred.await(auto.turnedOff)),
        Effect.raceFirst(Deferred.await(stopped))
      )
    })

    yield* follow({
      // Ended once the client is served no more, which a read for it may wait on as long as a page is busy.
      setUp: Effect.fn("ConfinedClient.setUp")(function*(target: Target) {
        // As the browser described it as it attached it, which for a frame in a process of its own is before it
        // names the frame's URL: such a frame is given to the client only on its own channels (`unnamed`), or
        // through the browser's discovery, once named.
        const { targetId, type, urlWhenAttached: url, parentId, openerId, openerFrameId } = target
        if (type === "page") followedPages.set(targetId, target)
        const described = {
          targetId,
          type,
          url,
          ...(parentId === undefined ? {} : { parentId }),
          ...(openerId === undefined ? {} : { openerId }),
          ...(openerFrameId === undefined ? {} : { openerFrameId }),
          browserContextId: ownContext
        }
        // A pop-up a frame of its opener page's own process opened, which is no target: its opener is shown to be
        // the client's should the frame tree of the opener page, a page of the client's, as the driver's own channel
        // reads it, hold that frame, and that frame's document have the storage key the pop-up's own document took
        // from it as it opened, a web page's. A frame that has changed document since, as one that another process
        // held then, does not show it. The tree's `securityOrigin` is not read: it is the origin of a frame's URL,
        // the same for every frame at the empty page or `about:srcdoc`, whatever origin its document has.
        const openerPage = openerId === undefined ? undefined : followedPages.get(openerId)
        if (
          openerPage !== undefined && openerFrameId !== undefined && openerFrameId !== openerId
          && ownTargets.has(openerPage.targetId) && !ownTargets.has(openerFrameId)
        ) {
          const inTree = (yield* frameIdsOf(openerPage)).has(openerFrameId)
          const openerKey = inTree ? yield* storageKeyOf(openerPage, openerFrameId) : Option.none<string>()
          const ownKey = Option.isSome(openerKey) ? yield* storageKeyOf(target, targetId) : Option.none<string>()
          if (
            Option.isSome(openerKey) && Option.isSome(ownKey) && ownKey.value === openerKey.value
            && webOrigin.test(openerKey.value)
          ) openersShown.add(targetId)
        }
        // A page, at any URL, that no frame of the client's is shown to have opened may be one the client is opening,
        // whose answer comes after this: decided once the client's openings have been answered.
        if (type === "page") {
          while (!ownTargets.has(targetId) && openings.inFlight > 0 && !givable(described, standing)) {
            yield* Deferred.await(openings.next)
          }
        }
        // Judged as it opens, while the browser holds it: the one time a pop-up is judged by who opened it. An
        // earlier refusal as not yet shown to be the client's, as the client's discovery could give of a pop-up
        // before its opener's frame tree is read, or of a page the client opens before the browser answers, is
        // judged again here; a refusal by URL is not.
        notYetShown.delete(targetId)
        if (!ownTargets.has(targetId) && !judge(described)) return
        const settings = autoAttach
        if (type === "page" && settings !== undefined) yield* attachClient(targetId, settings.waits)
      }, (effect) => Effect.raceFirst(effect, Deferred.await(stopped))),
      detached: (target) =>
        Effect.sync(() => {
          followedPages.delete(target.targetId)
        })
    })

    // A target of the client's judged again each time the browser describes it anew on the driver's own channel, which
    // the driver's own discovery of pages has it tell (`Targets`): taken from the client should it no longer be its own.
    yield* connection.observe(["Target.targetInfoChanged"], (event) => {
      const decoded = decodeTargetEvent(event.params)
      if (Option.isSome(decoded) && ownTargets.has(decoded.value.targetInfo.targetId)) judge(decoded.value.targetInfo)
    })

    /** Turns `serve`'s own auto-attach on or off, as `Target.setAutoAttach` on a browser's channel does. */
    const setAutoAttach = Effect.fn("ConfinedClient.setAutoAttach")(function*(
      settings: typeof AutoAttachSettings.Type
    ) {
      const pages = settings.autoAttach && takes(settings.filter ?? defaultFilter, "page")
      // Off, or for no page, the only targets it attaches: as off.
      if (!pages) {
        autoAttach = undefined
        // Those still attaching are let run, and their channels closed once they are attached; the answers that
        // opened pages wait for no attachment any more.
        for (const { auto } of attaching.values()) {
          if (auto === undefined) continue
          Deferred.doneUnsafe(auto.turnedOff, Exit.void)
          if (auto.hold !== undefined) Deferred.doneUnsafe(auto.hold, Exit.void)
        }
        for (const targetId of heldAnswers.keys()) sendHeldAnswer(targetId)
        const attachedSoFar = [...autoAttached.values()]
        autoAttached.clear()
        yield* Effect.forEach(
          attachedSoFar,
          (sessionId) => Effect.ignore(browserChannel.send("Target.detachFromTarget", { sessionId })),
          { discard: true }
        )
        return
      }
      autoAttach = { waits: settings.waitForDebuggerOnStart }
      // No longer waiting for the debugger: the pages still being attached run, unheld, and the client is told
      // so; those it was told wait still wait for it to let them run, as the browser's own auto-attach keeps them.
      if (!settings.waitForDebuggerOnStart) {
        for (const { auto } of attaching.values()) {
          if (auto?.hold !== undefined) Deferred.doneUnsafe(auto.hold, Exit.void)
        }
      }
      // The pages open already, which run, and so are attached unheld, as the browser attaches those.
      const { targetInfos } = yield* browserChannel.send("Target.getTargets")
      const open = targetInfos.filter((info) =>
        info.type === "page" && Option.match(decodeTargetInfo(info), { onNone: () => false, onSome: judge })
      )
      yield* Effect.forEach(open, (info) => attachClient(info.targetId, false), { discard: true })
    })

    // Each of the client's commands in turn, so that the browser gets them in the order the client wrote them.
    const onMessage = Effect.fn("ConfinedClient.onMessage")(function*(text: string) {
      const decoded = decodeCommand(text)
      if (Exit.isFailure(decoded)) {
        const id = Option.getOrUndefined(Option.map(decodeId(text), (message) => message.id))
        send({
          ...(id === undefined ? {} : { id }),
          error: id === undefined
            ? refusal("The message is not a command: JSON with an integer id", parseError)
            : refusal("The message is not a command: a method, and params that are an object", invalidRequest)
        })
        return
      }
      const command = decoded.value
      const answer = (reply: ForwardedAnswer) => send({ id: command.id, ...reply, ...channelOf(command.sessionId) })
      const channel = command.sessionId
      const ruling: Ruling = channel !== undefined && !channels.has(channel)
        ? refuse(channelGone)
        : command.method.includes(".")
        ? rule(command, channel === undefined)
        : refuse(refusal(`'${command.method}' wasn't found`, methodNotFound))
      switch (ruling._tag) {
        case "Refuse":
          answer({ error: ruling.refusal })
          break
        case "Answer":
          answer({ result: ruling.result })
          break
        case "AutoAttach":
          yield* setAutoAttach(ruling.settings)
          answer({ result: {} })
          break
        case "Forward": {
          // The client lets a page `serve` holds for it run.
          const hold = channel === undefined || command.method !== "Runtime.runIfWaitingForDebugger"
            ? undefined
            : holds.get(channel)
          if (channel !== undefined && hold !== undefined) {
            holds.delete(channel)
            Deferred.doneUnsafe(hold, Exit.void)
          }
          const { attaches, read } = ruling
          // The client's own attachment of a target on its browser channel waits for any other of it to end, and
          // is the one in progress until its answer.
          let answered: (() => void) | undefined
          if (attaches !== undefined) {
            while (attaching.has(attaches)) yield* attachmentEnded(attaches)
            answered = beginAttachment(attaches, undefined)
          }
          const opens = command.method === "Target.createTarget"
          if (opens) openings.inFlight += 1
          yield* connection.forward(
            { method: command.method, params: ruling.params, cdpSessionId: channel ?? browserChannelId },
            (reply) => {
              answered?.()
              const given = read === undefined || !("result" in reply) ? reply : { result: read(reply.result) }
              // Read, so the set-up of a page it opened, waiting to learn who opened it, may now decide.
              if (opens) openings.answered()
              const made = opens && "result" in given
                ? Option.getOrUndefined(Option.map(decodeTargetId(given.result), ({ targetId }) => targetId))
                : undefined
              // A page `serve`'s auto-attach is to attach, which the client has not been told of yet: its answer
              // waits for that, within a command's usual time (`heldAnswers`).
              if (made !== undefined && autoAttach !== undefined && !autoAttached.has(made)) {
                const sent = Deferred.makeUnsafe<void>()
                heldAnswers.set(made, { send: () => answer(given), sent })
                run(
                  Effect.sleep(defaultTimeout).pipe(
                    Effect.andThen(Effect.sync(() => sendHeldAnswer(made))),
                    // Its timer ends with it, however it was sent.
                    Effect.raceFirst(Deferred.await(sent))
                  )
                )
                return
              }
              answer(given)
            }
          ).pipe(Effect.onError(() =>
            Effect.sync(() => {
              answered?.()
              if (opens) openings.answered()
            })
          ))
        }
      }
    })

    yield* client.messages.pipe(
      Stream.runForEach(onMessage),
      // The client is served only while its browser channel lasts, which the connection's close ends too, and
      // while it has lost no event.
      Effect.raceFirst(browserChannel.ended("serving a DevTools client")),
      Effect.raceFirst(Deferred.await(clientEnded))
    )
  },
  // Everything it made for the client is let go as it ends.
  Effect.scoped
)

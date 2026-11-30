// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { existsSync } from "node:fs"
import { connect } from "node:net"
import { delimiter, dirname, join } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { stillStarted } from "./Processes.ts"
import { standInBrowser } from "./StandInBrowser.ts"
import { makeTestServer } from "./TestServer.ts"
import { isXrioBrowser } from "./XrioBrowser.ts"

const executablePath = process.env["XRIO_BROWSER_PATH"]
const screen = { width: 1920, height: 1080 }

/** Whether Xvfb is on the PATH, as a browser with windows on Linux needs it. */
const hasXvfb = (process.env["PATH"] ?? "").split(delimiter).some((directory) =>
  directory !== "" && existsSync(join(directory, "Xvfb"))
)

/** Whether the browser is Xrio Browser, asked only where the browser's windows are tested. */
const xrioBrowser = process.platform === "linux" && hasXvfb && (await isXrioBrowser())

/**
 * What a page reads of the surfaces an X server could change: the screen and
 * its depth, the window's position and size, the keyboard layout, what
 * WebAuthn offers, and WebGL, with what it and a 2D canvas draw.
 */
const probe = `(async () => {
  const hash = async (data) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("")
  const webgl = (kind) => {
    const gl = document.createElement("canvas").getContext(kind)
    if (gl === null) return null
    const info = gl.getExtension("WEBGL_debug_renderer_info")
    const names = [...new Set([...Object.keys(Object.getPrototypeOf(Object.getPrototypeOf(gl))),
      ...Object.keys(Object.getPrototypeOf(gl))])].filter((name) => /^(MAX_|ALIASED_)/.test(name)).toSorted()
    const precision = ["VERTEX_SHADER", "FRAGMENT_SHADER"].flatMap((shader) =>
      ["LOW_FLOAT", "MEDIUM_FLOAT", "HIGH_FLOAT", "LOW_INT", "MEDIUM_INT", "HIGH_INT"].map((type) => {
        const format = gl.getShaderPrecisionFormat(gl[shader], gl[type])
        return [shader + "." + type, [format.rangeMin, format.rangeMax, format.precision]]
      }))
    return {
      renderer: gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
      parameters: Object.fromEntries(names.map((name) => {
        const value = gl.getParameter(gl[name])
        return [name, ArrayBuffer.isView(value) ? [...value] : value]
      })),
      precision: Object.fromEntries(precision),
      extensions: gl.getSupportedExtensions().toSorted()
    }
  }
  const drawn = async () => {
    const canvas = document.createElement("canvas")
    canvas.width = 200
    canvas.height = 60
    const context = canvas.getContext("2d")
    context.fillStyle = "#f60"
    context.fillRect(10, 10, 100, 30)
    context.font = "16px sans-serif"
    context.fillStyle = "#069"
    context.fillText("Xrio 1.0", 4, 20)
    context.arc(80, 30, 20, 0, Math.PI * 2)
    context.stroke()
    const gl = document.createElement("canvas").getContext("webgl", { preserveDrawingBuffer: true })
    if (gl === null) return { canvas: await hash(context.getImageData(0, 0, 200, 60).data), webgl: null }
    const shader = (type, source) => {
      const compiled = gl.createShader(type)
      gl.shaderSource(compiled, source)
      gl.compileShader(compiled)
      return compiled
    }
    const program = gl.createProgram()
    gl.attachShader(program, shader(gl.VERTEX_SHADER,
      "attribute vec2 a;varying vec2 v;void main(){v=a;gl_Position=vec4(a,0.,1.);}"))
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER,
      "precision highp float;varying vec2 v;void main(){gl_FragColor=vec4(sin(v.x*7.),cos(v.y*5.),fract(v.x*v.y*3.),1.);}"))
    gl.linkProgram(program)
    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4)
    gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    return { canvas: await hash(context.getImageData(0, 0, 200, 60).data), webgl: await hash(pixels) }
  }
  return {
    screen: {
      width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
      colorDepth: screen.colorDepth, pixelDepth: screen.pixelDepth, devicePixelRatio
    },
    position: { screenX, screenY },
    size: { outerWidth, outerHeight, innerWidth, innerHeight },
    keyboard: Object.fromEntries([...await navigator.keyboard.getLayoutMap()].toSorted()),
    webAuthn: {
      platformAuthenticator: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
      capabilities: await PublicKeyCredential.getClientCapabilities()
    },
    webgl: webgl("webgl"),
    webgl2: webgl("webgl2"),
    drawn: await drawn()
  }
})()`

const Size = Schema.Struct({
  outerWidth: Schema.Number,
  outerHeight: Schema.Number,
  innerWidth: Schema.Number,
  innerHeight: Schema.Number
})

/** What a page read: its window's size apart, since X11 changes it (see below). */
const Reading = Schema.Struct({ size: Size })
const Surfaces = Schema.Record(Schema.String, Schema.Unknown)

/** What a page reads in a browser launched headless or with windows. */
const read = (headless: boolean) =>
  Effect.scoped(Effect.gen(function*() {
    const server = yield* makeTestServer
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless,
      screen,
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    yield* Page.navigate(page, `${server.origin}/`, { maxWait: "10 seconds", until: "load" })
    const { exceptionDetails, result } = yield* page.send("Runtime.evaluate", {
      expression: probe,
      awaitPromise: true,
      returnByValue: true
    })
    assert.isUndefined(exceptionDetails, exceptionDetails?.exception?.description)
    const { size } = yield* Schema.decodeUnknownEffect(Reading)(result.value)
    const surfaces = yield* Schema.decodeUnknownEffect(Surfaces)(result.value)
    return { size, surfaces: Object.fromEntries(Object.entries(surfaces).filter(([surface]) => surface !== "size")) }
  }))

/** What an X server answers a client's connection setup: 0 refuses, 1 accepts (the X protocol's setup reply). */
const answer = (socket: string, cookie?: Uint8Array) =>
  Effect.callback<number, Error>((resume) => {
    const client = connect(socket, () => client.write(Browser.connectionSetup(cookie)))
    client.once("data", (reply) => {
      client.destroy()
      resume(Effect.succeed(reply[0] ?? -1))
    })
    client.once("error", (error) => resume(Effect.fail(error)))
  })

/**
 * The X server given a cookie whose path starts with `path`, found by its
 * command line, whose arguments each end with a null character: end `path`
 * with one to match that path alone.
 */
const xvfbGiven = Effect.fn("xvfbGiven")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  for (const entry of yield* fileSystem.readDirectory("/proc")) {
    const commandLine = yield* fileSystem.readFileString(`/proc/${entry}/cmdline`).pipe(Effect.orElseSucceed(() => ""))
    if (commandLine.includes(`\0-auth\0${path}`)) return Number(entry)
  }
  return yield* Effect.die(`no X server was given a cookie at or under ${path.replace("\0", "")}`)
})

/**
 * Kills a launcher of a browser with windows, alone, waits for its X server
 * to end once the browser has gone, giving the browser up to fifty seconds
 * to close, and checks that a later launch leaves nothing named `xrio-*` of
 * either, the server's cookie included, in the temporary directory.
 */
const xvfbEndsOnceKilled = Effect.fn("xvfbEndsOnceKilled")(function*(browser: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const { directory, environment } = yield* Launcher.temporaryDirectory
  const launched = yield* Launcher.start(browser, environment, { headless: false })
  // Wherever in the temporary directory its cookie is, so that the check below sees one left.
  const xvfb = yield* xvfbGiven(`${directory}/`)
  // Should the check fail, the server would outlive the test, and nothing else would stop it.
  const { started } = UserDataDir.parseStat(yield* fileSystem.readFileString(`/proc/${xvfb}/stat`))
  // Signalled only while it has that start, read in the same step as the signal (`stillStarted`, which never passes a
  // start that cannot be read), so that a process given its ID since it ended is not.
  yield* Effect.addFinalizer(() =>
    Effect.ignore(Effect.try(() => {
      if (stillStarted(xvfb, started)) process.kill(xvfb, "SIGKILL")
    }))
  )
  yield* Launcher.killLauncher(launched)
  // Its shutdown syncs its profile to disk, which takes seconds when the disk is busy.
  yield* Launcher.untilEnded(launched.browser, "50 seconds")
  yield* Launcher.untilEnded(xvfb)
  yield* UserDataDir.removeAbandoned(directory)
  // Checked once every process in the browser's group has ended, so that a late write is caught rather than raced.
  yield* Launcher.untilGroupEnded(launched.browser)
  assert.deepStrictEqual((yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("xrio-")), [])
})

describe.skipIf(process.platform !== "linux" || !hasXvfb)("A browser with windows on Linux", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("on an X server of its own", (it) => {
    it.effect("which accepts only clients with its cookie", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { environment: { DISPLAY, XAUTHORITY }, switches } = yield* Browser.virtualDisplay(
          screen,
          yield* fileSystem.makeTempDirectoryScoped(),
          Browser.environmentFrom(process.env)
        )
        assert.deepStrictEqual(switches, ["--ozone-platform=x11"])
        const socket = `/tmp/.X11-unix/X${DISPLAY.slice(1)}`
        const cookie = (yield* fileSystem.readFile(XAUTHORITY)).slice(-16)
        assert.strictEqual(yield* answer(socket), 0)
        assert.strictEqual(yield* answer(socket, new Uint8Array(16)), 0)
        assert.strictEqual(yield* answer(socket, cookie), 1)
        // Its abstract socket too, which clients try first.
        assert.strictEqual(yield* answer(`\0${socket}`, cookie), 1)
        assert.strictEqual((yield* fileSystem.stat(XAUTHORITY)).mode & 0o077, 0)
      }))

    // The Engine's environment holds credentials, which a record of the
    // server's crash would keep with its environment.
    it.effect("which starts with no variable but the browser's PATH", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* fileSystem.makeTempDirectoryScoped()
        // Not this process's PATH, so that the server's can have come only from the browser's environment.
        const path = `${process.env["PATH"] ?? ""}${delimiter}${directory}`
        yield* Browser.virtualDisplay(screen, directory, { ...Browser.environmentFrom(process.env), PATH: path })
        const xvfb = yield* xvfbGiven(`${directory}/Xauthority\0`)
        const environment = yield* fileSystem.readFileString(`/proc/${xvfb}/environ`)
        assert.deepStrictEqual(environment.split("\0").filter((variable) => variable !== ""), [`PATH=${path}`])
      }))

    // A stand-in browser never connects to the X server, as a browser would
    // not whose launcher is killed before it opens its first window.
    it.effect("which ends, with its cookie, once its launcher is killed before a browser connects", () =>
      Effect.flatMap(standInBrowser(), xvfbEndsOnceKilled))

    it.effect.skipIf(executablePath === undefined)(
      "which ends, with its cookie, once a killed launcher's browser has closed",
      () => xvfbEndsOnceKilled(executablePath ?? "")
    )

    // On Linux, the network service may open any file under the user data
    // directory, and a client with the cookie could watch and type into the
    // browser's windows.
    it.effect.skipIf(executablePath === undefined)(
      "whose cookie is beside the browser's user data directory, out of it",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { userDataDir } = yield* Browser.launch({
            executablePath: executablePath ?? "",
            headless: false,
            screen,
            webRtcPolicy: "default",
            environment: Browser.environmentFrom(process.env)
          })
          const authority = `${dirname(userDataDir)}/Xauthority`
          yield* xvfbGiven(`${authority}\0`)
          assert.strictEqual((yield* fileSystem.stat(authority)).mode & 0o077, 0)
        })
    )

    it.effect.skipIf(executablePath === undefined)("even in a Wayland session", () =>
      Effect.gen(function*() {
        // Chrome would choose Wayland for this session, and fail to start
        // without its compositor, were it not told to use X11.
        const { connection } = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: false,
          screen,
          webRtcPolicy: "default",
          environment: {
            ...Browser.environmentFrom(process.env),
            XDG_SESSION_TYPE: "wayland",
            WAYLAND_DISPLAY: "xrio-no-compositor"
          },
          startTimeout: "10 seconds"
        })
        const { targetId } = yield* connection.send("Target.createTarget", { url: "about:blank" })
        assert.isString(targetId)
      }))

    // In Xrio Browser alone: only its GPU sandbox starts here, and without it
    // the driver's switches leave a browser no GL, so no WebGL.
    it.effect.skipIf(!xrioBrowser)("reads as a headless one", () =>
      Effect.gen(function*() {
        const headless = yield* read(true)
        const headed = yield* read(false)
        assert.isNotNull(headed.surfaces["webgl"], "no WebGL")
        assert.isNotNull(headed.surfaces["webgl2"], "no WebGL")
        assert.deepStrictEqual(headed.surfaces, headless.surfaces)
        // On X11, Chrome makes a window exactly the size of a screen one
        // pixel smaller, so that window managers do not take it for full
        // screen (`X11Window::AdjustSizeForDisplay`).
        const { innerHeight, innerWidth, outerHeight, outerWidth } = headless.size
        assert.deepStrictEqual(headed.size, {
          outerWidth: outerWidth - 1,
          outerHeight: outerHeight - 1,
          innerWidth: innerWidth - 1,
          innerHeight: innerHeight - 1
        })
      }))
  })
})

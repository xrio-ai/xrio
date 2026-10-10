// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** Starts a scoped native speech service and returns its runtime directory. */
export const startSpeechDispatcher = Effect.fn("Speech.startSpeechDispatcher")(
  function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const speechDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "speech-parity-" })
    const runtimeDirectory = `${speechDirectory}/runtime`
    yield* fileSystem.makeDirectory(runtimeDirectory)
    yield* fileSystem.chmod(runtimeDirectory, 0o700)
    yield* fileSystem.makeDirectory(`${speechDirectory}/log`)
    const configuration = `${speechDirectory}/speechd.conf`
    yield* fileSystem.writeFileString(
      configuration,
      `CommunicationMethod "unix_socket"
SocketPath "default"
Timeout 0
LogLevel 3
LogDir "${speechDirectory}/log"
AddModule "espeak-ng" "/usr/lib/speech-dispatcher-modules/sd_espeak-ng" "/etc/speech-dispatcher/modules/espeak-ng.conf"
DefaultModule "espeak-ng"
AudioOutputMethod "alsa"
AudioALSADevice "null"
`
    )
    yield* spawner.spawn(ChildProcess.make("speech-dispatcher", [
      "--run-single",
      "--config-dir",
      speechDirectory,
      "--communication-method",
      "unix_socket",
      "--socket-path",
      "default",
      "--pid-file",
      `${speechDirectory}/speechd.pid`,
      "--timeout",
      "0"
    ], {
      env: { XDG_RUNTIME_DIR: runtimeDirectory },
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      forceKillAfter: "5 seconds"
    }))
    yield* Effect.gen(function*() {
      while (!(yield* fileSystem.exists(`${runtimeDirectory}/speech-dispatcher/speechd.sock`))) {
        yield* Effect.sleep("10 millis")
      }
    }).pipe(Effect.timeout("10 seconds"))
    return runtimeDirectory
  }
)

// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { browserEventBound } from "./Launch.ts"

/** Starts scoped native speech with a clocked silent sink and returns its runtime directory. */
export const startSpeechDispatcher = Effect.fn("Speech.startSpeechDispatcher")(
  function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const speechDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "speech-parity-" })
    const runtimeDirectory = `${speechDirectory}/runtime`
    yield* fileSystem.makeDirectory(runtimeDirectory)
    yield* fileSystem.chmod(runtimeDirectory, 0o700)
    yield* fileSystem.makeDirectory(`${speechDirectory}/log`)
    const pulseSocket = `${runtimeDirectory}/pulse.sock`
    const pulseConfiguration = `${speechDirectory}/pulse.conf`
    yield* fileSystem.writeFileString(pulseConfiguration, "")
    // Keep both services' PulseAudio configuration, cookies and state inside
    // this fixture, away from the home directory shared by later jobs.
    const pulseEnvironment = {
      XDG_RUNTIME_DIR: runtimeDirectory,
      XDG_CONFIG_HOME: `${speechDirectory}/config`,
      PULSE_CONFIG: pulseConfiguration,
      PULSE_CLIENTCONFIG: pulseConfiguration,
      PULSE_STATE_PATH: `${speechDirectory}/state`,
      PULSE_COOKIE: `${speechDirectory}/pulse.cookie`,
      // The pinned Speech Dispatcher ignores AudioPulseServer in its configuration.
      PULSE_SERVER: `unix:${pulseSocket}`
    }
    const audioConfiguration = `${speechDirectory}/pulse.pa`
    yield* fileSystem.writeFileString(
      audioConfiguration,
      `load-module module-null-sink sink_name=parity
load-module module-native-protocol-unix socket=${pulseSocket} auth-anonymous=1 auth-cookie=${pulseEnvironment.PULSE_COOKIE}
`
    )
    // The ALSA null sink consumes PCM immediately. PulseAudio's null sink uses
    // a real-time clock, giving native speech a paced playback window.
    yield* spawner.spawn(ChildProcess.make("pulseaudio", [
      "--daemonize=no",
      "--exit-idle-time=-1",
      "--use-pid-file=no",
      "--file",
      audioConfiguration,
      "-n"
    ], {
      env: pulseEnvironment,
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      forceKillAfter: "5 seconds"
    }))
    yield* Effect.gen(function*() {
      while (!(yield* fileSystem.exists(pulseSocket))) yield* Effect.sleep("10 millis")
    }).pipe(Effect.timeout(browserEventBound))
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
AudioOutputMethod "pulse"
AudioPulseDevice "parity"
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
      env: pulseEnvironment,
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
    }).pipe(Effect.timeout(browserEventBound))
    return runtimeDirectory
  }
)

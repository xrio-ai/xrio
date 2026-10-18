// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"

/** What Chrome of a Persona's operating system reports for it. */
export interface ExpectedPlatform {
  /** `navigator.platform`. */
  readonly platform: string
  /** The platform in the User-Agent, which Chrome freezes to one value per operating system. */
  readonly userAgentPlatform: string
  /** `navigator.userAgentData.platform` and the `Sec-CH-UA-Platform` header. */
  readonly clientHintsPlatform: string
}

/**
 * Chrome reports 64-bit Windows as Win32, every Mac as MacIntel and every Linux
 * as Linux x86_64 in `navigator.platform`, and freezes the User-Agent's platform: Windows NT 10.0
 * on every Windows, macOS 10.15.7 on every Mac and x86_64 on every Linux.
 * The real values go only to the Client Hints that ask for them.
 */
export const expectedPlatform = (operatingSystem: Persona["operatingSystem"]): ExpectedPlatform =>
  ({
    windows: { platform: "Win32", userAgentPlatform: "Windows NT 10.0; Win64; x64", clientHintsPlatform: "Windows" },
    macos: {
      platform: "MacIntel",
      userAgentPlatform: "Macintosh; Intel Mac OS X 10_15_7",
      clientHintsPlatform: "macOS"
    },
    linux: {
      platform: "Linux x86_64",
      userAgentPlatform: "X11; Linux x86_64",
      clientHintsPlatform: "Linux"
    }
  })[operatingSystem.name]

/** Chrome's reduced User-Agent: the platform and the major version, nothing else. */
export const expectedUserAgent = (operatingSystem: Persona["operatingSystem"], browserVersion: string) =>
  `Mozilla/5.0 (${expectedPlatform(operatingSystem).userAgentPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${browserVersion.split(".")[0]}.0.0.0 Safari/537.36`

/** Why the browser refuses an operating system whose complete surfaces are not delivered. */
export const operatingSystemRefusal = (name: "macos" | "linux"): string =>
  name === "macos"
    ? "operatingSystem: macos Personas cannot apply window geometry, fonts, graphics, audio, media and system colors"
    : "operatingSystem: linux Personas cannot apply window geometry, fonts, graphics and media"

const gamuts = ["srgb", "p3", "rec2020"] as const

/** The color gamuts a screen matches: its own and every narrower one. */
export const gamutsThrough = (gamut: Persona["display"]["colorGamut"]) => gamuts.slice(0, gamuts.indexOf(gamut) + 1)

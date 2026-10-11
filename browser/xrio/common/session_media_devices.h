// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MEDIA_DEVICES_H_
#define XRIO_COMMON_SESSION_MEDIA_DEVICES_H_

#include <array>
#include <cstddef>
#include <optional>
#include <string_view>

#include "base/command_line.h"
#include "base/strings/string_split.h"

namespace xrio {

// The kinds of media device a Session's Persona has, as MediaDeviceInfo.kind
// names them, joined by commas. Only a Session's renderers get the switch, so
// an empty value means a Session without devices.
inline constexpr char kSessionMediaDevicesSwitch[] = "session-media-devices";

// Each kind's place in Chrome's order of kinds, which is also the order pages
// list them in.
inline constexpr size_t kAudioInputKind = 0;
inline constexpr size_t kVideoInputKind = 1;
inline constexpr size_t kAudioOutputKind = 2;
inline constexpr std::array<std::string_view, 3> kSessionMediaDeviceKinds = {
    "audioinput", "videoinput", "audiooutput"};

// Whether the Session has each kind, in Chrome's order of kinds.
using SessionMediaDevices = std::array<bool, kSessionMediaDeviceKinds.size()>;

// Null outside a Session's renderer, which keeps the host's devices.
inline std::optional<SessionMediaDevices> GetSessionMediaDevices() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer" ||
      !command_line.HasSwitch(kSessionMediaDevicesSwitch)) {
    return std::nullopt;
  }
  SessionMediaDevices devices{};
  const auto value =
      command_line.GetSwitchValueASCII(kSessionMediaDevicesSwitch);
  for (const auto kind : base::SplitStringPiece(
           value, ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    for (size_t i = 0; i < kSessionMediaDeviceKinds.size(); ++i) {
      if (kind == kSessionMediaDeviceKinds[i]) {
        devices[i] = true;
      }
    }
  }
  return devices;
}

// Before a page has permission, Chrome lists only the first device of each
// kind, with its id, group and label blank, and no capabilities. A Session's
// pages never gain that permission from a prompt, since device capture is
// refused before Chrome asks, so its renderer replaces whatever the browser
// sends, the host's devices, with one such entry for each kind its Persona
// has. `enumeration` holds one list per kind, in Chrome's order; the
// capabilities, which Chrome sends only with permission, are cleared.
template <typename Enumeration,
          typename VideoCapabilities,
          typename AudioCapabilities>
void PresentSessionMediaDevices(Enumeration& enumeration,
                                VideoCapabilities& video_capabilities,
                                AudioCapabilities& audio_capabilities) {
  const auto devices = GetSessionMediaDevices();
  if (!devices) {
    return;
  }
  // Blink's lists count in 32 bits, so index with the list's own size type.
  using Index = decltype(enumeration.size());
  for (Index i = 0; i < enumeration.size() && i < devices->size(); ++i) {
    enumeration[i].clear();
    if ((*devices)[i]) {
      enumeration[i].emplace_back();
    }
  }
  video_capabilities.clear();
  audio_capabilities.clear();
}

// How a Session refuses a request to capture from a device.
enum class SessionCaptureRefusal {
  // The Persona has every kind asked for, so the request is denied, as when
  // the user blocks the prompt.
  kDenied,
  // The Persona lacks a kind asked for. Chrome looks for every device before
  // it asks for permission, so none is found.
  kNotFound,
};

// A Session never captures from a device, whatever the host has. Null outside
// a Session's renderer, and for a request that asks for no device, such as
// screen capture, which keeps Chrome's own handling.
inline std::optional<SessionCaptureRefusal> GetSessionCaptureRefusal(
    bool audio_input,
    bool video_input) {
  const auto devices = GetSessionMediaDevices();
  if (!devices || (!audio_input && !video_input)) {
    return std::nullopt;
  }
  const bool found = (!audio_input || (*devices)[kAudioInputKind]) &&
                     (!video_input || (*devices)[kVideoInputKind]);
  return found ? SessionCaptureRefusal::kDenied
               : SessionCaptureRefusal::kNotFound;
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MEDIA_DEVICES_H_

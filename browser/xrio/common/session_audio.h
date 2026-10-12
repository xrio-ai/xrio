// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_AUDIO_H_
#define XRIO_COMMON_SESSION_AUDIO_H_

#include <cmath>

#include "xrio/common/session_platform.h"
#include "xrio/common/windows_log10f.h"

namespace xrio {

// The Session's audio output device as Windows opens it in shared mode: its
// sample rate, channel count and engine period in frames, such as
// "48000,2,480".
inline constexpr char kSessionAudioDeviceSwitch[] = "session-audio-device";

// The output latency Chrome measures on the Session's device for the
// interactive, balanced and playback latency hints, in milliseconds, such as
// "48,40,48".
inline constexpr char kSessionAudioOutputLatencySwitch[] =
    "session-audio-output-latency";

// Web Audio computes decibels with the C runtime's log10f, which rounds some
// values differently on Windows than glibc does, so a Session that presents
// Windows computes them as Windows does. Read once: the audio thread calls
// this for every rendered frame of a compressor.
inline float SessionLog10f(float value) {
  static const bool windows = GetSessionPlatform() == kWindowsNavigatorPlatform;
  return windows ? WindowsLog10f(value) : std::log10(value);
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_AUDIO_H_

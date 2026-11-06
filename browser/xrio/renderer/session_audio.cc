// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/session_audio.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <optional>
#include <string>

#include "base/command_line.h"
#include "base/notreached.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "media/base/channel_layout.h"
#include "xrio/common/session_audio.h"
#include "xrio/common/session_platform.h"

namespace xrio {
namespace {

// Reads three comma-separated whole numbers from a switch that only a
// Session's renderer receives.
std::optional<std::array<int, 3>> RendererNumbers(const char* name) {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer") {
    return std::nullopt;
  }
  const std::string value = command_line.GetSwitchValueASCII(name);
  const auto parts = base::SplitStringPiece(value, ",", base::KEEP_WHITESPACE,
                                            base::SPLIT_WANT_ALL);
  std::array<int, 3> numbers;
  if (parts.size() != numbers.size()) {
    return std::nullopt;
  }
  for (size_t i = 0; i < numbers.size(); ++i) {
    if (!base::StringToInt(parts[i], &numbers[i])) {
      return std::nullopt;
    }
  }
  return numbers;
}

}  // namespace

media::AudioParameters SessionAudioOutputParameters(
    const blink::WebAudioSinkDescriptor& sink,
    const media::AudioParameters& native) {
  const auto device = RendererNumbers(kSessionAudioDeviceSwitch);
  if (!device || !native.IsValid() ||
      sink.Type() != blink::WebAudioSinkDescriptor::kAudible) {
    return native;
  }
  const auto [sample_rate, channels, period] = *device;
  return media::AudioParameters(
      native.format(), media::ChannelLayoutConfig::Guess(channels), sample_rate,
      period,
      media::AudioParameters::HardwareCapabilities(period, period, period,
                                                   /*require_offload=*/false));
}

int SessionWebAudioBufferSize(const blink::WebAudioLatencyHint& latency_hint,
                              int sample_rate,
                              int default_buffer_size,
                              int native_buffer_size) {
  if (GetSessionPlatform() != kWindowsNavigatorPlatform) {
    return native_buffer_size;
  }
  switch (latency_hint.Category()) {
    case blink::WebAudioLatencyHint::kCategoryInteractive:
    case blink::WebAudioLatencyHint::kCategoryExact:
      // The device's period, or for an exact hint a multiple of it, on every
      // desktop, given a device whose only period is its default.
      return native_buffer_size;
    case blink::WebAudioLatencyHint::kCategoryBalanced:
      // Windows keeps the device's period, where Linux uses 10 ms.
      return default_buffer_size;
    case blink::WebAudioLatencyHint::kCategoryPlayback: {
      // Windows rounds 20 ms up to whole periods, where Linux rounds it up to
      // a power of two (media::AudioLatency::GetHighLatencyBufferSize).
      const double twenty_ms = 2.0 * sample_rate / 100;
      const int periods =
          static_cast<int>(std::ceil(twenty_ms / default_buffer_size));
      return std::max(default_buffer_size, periods * default_buffer_size);
    }
    case blink::WebAudioLatencyHint::kLastValue:
      NOTREACHED();
  }
  NOTREACHED();
}

std::optional<base::TimeDelta> SessionAudioOutputLatency(
    const blink::WebAudioSinkDescriptor& sink,
    const blink::WebAudioLatencyHint& latency_hint) {
  const auto latencies = RendererNumbers(kSessionAudioOutputLatencySwitch);
  if (!latencies || sink.Type() != blink::WebAudioSinkDescriptor::kAudible) {
    return std::nullopt;
  }
  const auto [interactive, balanced, playback] = *latencies;
  switch (latency_hint.Category()) {
    case blink::WebAudioLatencyHint::kCategoryInteractive:
    // The Persona holds the three named hints, so an exact one reports the
    // default hint's.
    case blink::WebAudioLatencyHint::kCategoryExact:
      return base::Milliseconds(interactive);
    case blink::WebAudioLatencyHint::kCategoryBalanced:
      return base::Milliseconds(balanced);
    case blink::WebAudioLatencyHint::kCategoryPlayback:
      return base::Milliseconds(playback);
    case blink::WebAudioLatencyHint::kLastValue:
      NOTREACHED();
  }
  NOTREACHED();
}

}  // namespace xrio

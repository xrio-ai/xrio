// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_SESSION_AUDIO_H_
#define XRIO_RENDERER_SESSION_AUDIO_H_

#include <optional>

#include "base/time/time.h"
#include "media/base/audio_parameters.h"
#include "third_party/blink/public/platform/web_audio_latency_hint.h"
#include "third_party/blink/public/platform/web_audio_sink_descriptor.h"

namespace xrio {

// The Session's output device in place of the host's, as Web Audio reads it:
// its sample rate, channels and engine period. Chrome on Windows also reads
// the engine's smallest and largest periods; a Persona holds only the
// default, as on a device whose engine has no other. Outside a Session's
// renderer, when the host has no valid device, or for a sink without an output
// device, whose parameters Chrome takes from no device, returns `native`.
media::AudioParameters SessionAudioOutputParameters(
    const blink::WebAudioSinkDescriptor& sink,
    const media::AudioParameters& native);

// The buffer Chrome on the Session's operating system gives a context with
// `latency_hint`, from the device's period at the context's `sample_rate`,
// `default_buffer_size`. Linux sizes some hints differently from Windows;
// macOS sizes them as Linux does. Returns `native_buffer_size` outside a
// Session that presents Windows.
int SessionWebAudioBufferSize(const blink::WebAudioLatencyHint& latency_hint,
                              int sample_rate,
                              int default_buffer_size,
                              int native_buffer_size);

// The output latency the Session's device reports to a context with
// `latency_hint`, in place of the host's. Returns nullopt outside a Session's
// renderer, and for a context without an output device, whose silent sink
// reports the delay Chrome computes for it on every platform.
std::optional<base::TimeDelta> SessionAudioOutputLatency(
    const blink::WebAudioSinkDescriptor& sink,
    const blink::WebAudioLatencyHint& latency_hint);

}  // namespace xrio

#endif  // XRIO_RENDERER_SESSION_AUDIO_H_

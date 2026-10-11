// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MEDIA_H_
#define XRIO_COMMON_SESSION_MEDIA_H_

#include <optional>
#include <string_view>

#include "media/base/supported_video_decoder_config.h"
#include "media/base/video_codecs.h"
#include "media/video/video_encode_accelerator.h"

namespace base {
class CommandLine;
}

namespace gfx {
class Size;
}

namespace xrio {

// The browser derives these from a Session's Persona and passes them only to
// its renderers, which answer from them in place of the host's GPU.
inline constexpr char kSessionVideoDecodersSwitch[] = "session-video-decoders";
inline constexpr char kSessionVideoEncodersSwitch[] = "session-video-encoders";
inline constexpr char kSessionXheAacSwitch[] = "session-xhe-aac";

// What a Session's GPU and operating system decode and encode, in the form
// Chrome's GPU process reports them to a renderer.
struct SessionMedia {
  SessionMedia();
  SessionMedia(const SessionMedia&);
  SessionMedia& operator=(const SessionMedia&);
  ~SessionMedia();

  // Whether the GPU decodes this profile and coded size, as Chrome's GPU
  // factories answer for content without alpha or encryption.
  bool DecodesInHardware(media::VideoCodecProfile profile,
                         const gfx::Size& coded_size) const;

  media::SupportedVideoDecoderConfigs video_decoders;
  media::VideoEncodeAccelerator::SupportedProfiles video_encoders;
  // xHE-AAC, which Chrome decodes only through the operating system.
  bool xhe_aac = false;
};

// Reads a frame size as Chrome writes one, such as "1920x1080"; null unless
// both sides are positive.
std::optional<gfx::Size> ParseFrameSize(std::string_view text);

// Passes a Session's media to one of its renderers.
void AppendSessionMediaSwitches(const SessionMedia& session_media,
                                base::CommandLine& command_line);

// Null outside a Session's renderer, and in a Session whose operating
// system's codecs Xrio does not present, which keeps the host's answers.
std::optional<SessionMedia> GetSessionMedia();

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MEDIA_H_

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_media.h"

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include "base/command_line.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "media/base/encryption_scheme.h"
#include "media/base/media_util.h"
#include "media/base/svc_scalability_mode.h"
#include "media/base/video_color_space.h"
#include "media/base/video_decoder_config.h"
#include "media/base/video_transformation.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"

namespace xrio {
namespace {

using EncoderProfile = media::VideoEncodeAccelerator::SupportedProfile;

// Entries are separated by commas and their fields by colons; a decoder is
// its profile range and its smallest and largest coded size, an encoder its
// profile, sizes, frame rate, rate control modes and scalability modes. The
// browser writes them, so a value that does not parse is treated as absent.
constexpr char kEntrySeparator[] = ",";
constexpr char kFieldSeparator[] = ":";

// Every part, so a missing field shows.
std::vector<std::string_view> Fields(std::string_view text,
                                     std::string_view separator) {
  return base::SplitStringPiece(text, separator, base::KEEP_WHITESPACE,
                                base::SPLIT_WANT_ALL);
}

// The parts of a list, where an empty list is valid.
std::vector<std::string_view> Items(std::string_view text,
                                    std::string_view separator) {
  return base::SplitStringPiece(text, separator, base::KEEP_WHITESPACE,
                                base::SPLIT_WANT_NONEMPTY);
}

std::optional<media::VideoCodecProfile> ParseProfile(std::string_view text) {
  int value = 0;
  if (!base::StringToInt(text, &value) ||
      value <= media::VIDEO_CODEC_PROFILE_UNKNOWN ||
      value > media::VIDEO_CODEC_PROFILE_MAX) {
    return std::nullopt;
  }
  return static_cast<media::VideoCodecProfile>(value);
}

std::string DecoderEntry(const media::SupportedVideoDecoderConfig& decoder) {
  return base::JoinString(
      {base::NumberToString(static_cast<int>(decoder.profile_min)),
       base::NumberToString(static_cast<int>(decoder.profile_max)),
       decoder.coded_size_min.ToString(), decoder.coded_size_max.ToString()},
      kFieldSeparator);
}

std::optional<media::SupportedVideoDecoderConfig> ParseDecoder(
    std::string_view text) {
  const auto fields = Fields(text, kFieldSeparator);
  if (fields.size() != 4) {
    return std::nullopt;
  }
  const auto profile_min = ParseProfile(fields[0]);
  const auto profile_max = ParseProfile(fields[1]);
  const auto size_min = ParseFrameSize(fields[2]);
  const auto size_max = ParseFrameSize(fields[3]);
  if (!profile_min || !profile_max || !size_min || !size_max) {
    return std::nullopt;
  }
  // Windows' D3D11 decoders report clear content only.
  const media::SupportedVideoDecoderConfig decoder(
      *profile_min, *profile_max, *size_min, *size_max,
      /*allow_encrypted=*/false, /*require_encrypted=*/false);
  if (!decoder.IsValid()) {
    return std::nullopt;
  }
  return decoder;
}

std::string EncoderEntry(const EncoderProfile& encoder) {
  std::vector<std::string> scalability_modes;
  for (const auto mode : encoder.scalability_modes) {
    scalability_modes.push_back(base::NumberToString(static_cast<int>(mode)));
  }
  return base::JoinString(
      {base::NumberToString(static_cast<int>(encoder.profile)),
       encoder.min_resolution.ToString(), encoder.max_resolution.ToString(),
       base::StrCat({base::NumberToString(encoder.max_framerate_numerator), "/",
                     base::NumberToString(encoder.max_framerate_denominator)}),
       base::NumberToString(static_cast<int>(encoder.rate_control_modes)),
       base::JoinString(scalability_modes, "+")},
      kFieldSeparator);
}

std::optional<EncoderProfile> ParseEncoder(std::string_view text) {
  const auto fields = Fields(text, kFieldSeparator);
  if (fields.size() != 6) {
    return std::nullopt;
  }
  const auto profile = ParseProfile(fields[0]);
  const auto size_min = ParseFrameSize(fields[1]);
  const auto size_max = ParseFrameSize(fields[2]);
  const auto framerate = Fields(fields[3], "/");
  unsigned numerator = 0;
  unsigned denominator = 0;
  unsigned rate_control_modes = 0;
  if (!profile || !size_min || !size_max || framerate.size() != 2 ||
      !base::StringToUint(framerate[0], &numerator) ||
      !base::StringToUint(framerate[1], &denominator) || denominator == 0 ||
      !base::StringToUint(fields[4], &rate_control_modes) ||
      rate_control_modes > (media::VideoEncodeAccelerator::kConstantMode |
                            media::VideoEncodeAccelerator::kVariableMode |
                            media::VideoEncodeAccelerator::kExternalMode)) {
    return std::nullopt;
  }
  EncoderProfile encoder(
      *profile, *size_max, numerator, denominator,
      static_cast<media::VideoEncodeAccelerator::SupportedRateControlMode>(
          rate_control_modes));
  encoder.min_resolution = *size_min;
  for (const auto mode : Items(fields[5], "+")) {
    int value = 0;
    if (!base::StringToInt(mode, &value) || value < 0 ||
        value > static_cast<int>(media::SVCScalabilityMode::kMaxValue)) {
      return std::nullopt;
    }
    encoder.scalability_modes.push_back(
        static_cast<media::SVCScalabilityMode>(value));
  }
  return encoder;
}

}  // namespace

std::optional<gfx::Size> ParseFrameSize(std::string_view text) {
  const auto sides = Fields(text, "x");
  int width = 0;
  int height = 0;
  if (sides.size() != 2 || !base::StringToInt(sides[0], &width) ||
      !base::StringToInt(sides[1], &height) || width <= 0 || height <= 0) {
    return std::nullopt;
  }
  return gfx::Size(width, height);
}

SessionMedia::SessionMedia() = default;
SessionMedia::SessionMedia(const SessionMedia&) = default;
SessionMedia& SessionMedia::operator=(const SessionMedia&) = default;
SessionMedia::~SessionMedia() = default;

bool SessionMedia::DecodesInHardware(media::VideoCodecProfile profile,
                                     const gfx::Size& coded_size) const {
  const media::VideoDecoderConfig config(
      media::VideoCodecProfileToVideoCodec(profile), profile,
      media::VideoDecoderConfig::AlphaMode::kIsOpaque, media::VideoColorSpace(),
      media::VideoTransformation(), coded_size, gfx::Rect(coded_size),
      coded_size, media::EmptyExtraData(),
      media::EncryptionScheme::kUnencrypted);
  return media::IsVideoDecoderConfigSupported(video_decoders, config);
}

void AppendSessionMediaSwitches(const SessionMedia& session_media,
                                base::CommandLine& command_line) {
  std::vector<std::string> decoders;
  for (const auto& decoder : session_media.video_decoders) {
    decoders.push_back(DecoderEntry(decoder));
  }
  std::vector<std::string> encoders;
  for (const auto& encoder : session_media.video_encoders) {
    encoders.push_back(EncoderEntry(encoder));
  }
  command_line.AppendSwitchASCII(kSessionVideoDecodersSwitch,
                                 base::JoinString(decoders, kEntrySeparator));
  command_line.AppendSwitchASCII(kSessionVideoEncodersSwitch,
                                 base::JoinString(encoders, kEntrySeparator));
  if (session_media.xhe_aac) {
    command_line.AppendSwitch(kSessionXheAacSwitch);
  }
}

std::optional<SessionMedia> GetSessionMedia() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer" ||
      !command_line.HasSwitch(kSessionVideoDecodersSwitch)) {
    return std::nullopt;
  }
  // The entries point into these values.
  const auto decoders =
      command_line.GetSwitchValueASCII(kSessionVideoDecodersSwitch);
  const auto encoders =
      command_line.GetSwitchValueASCII(kSessionVideoEncodersSwitch);
  SessionMedia session_media;
  for (const auto entry : Items(decoders, kEntrySeparator)) {
    auto decoder = ParseDecoder(entry);
    if (!decoder) {
      return std::nullopt;
    }
    session_media.video_decoders.push_back(*decoder);
  }
  for (const auto entry : Items(encoders, kEntrySeparator)) {
    auto encoder = ParseEncoder(entry);
    if (!encoder) {
      return std::nullopt;
    }
    session_media.video_encoders.push_back(*encoder);
  }
  session_media.xhe_aac = command_line.HasSwitch(kSessionXheAacSwitch);
  return session_media;
}

}  // namespace xrio

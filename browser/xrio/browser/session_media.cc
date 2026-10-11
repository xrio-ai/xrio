// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_media.h"

#include <algorithm>
#include <cstdint>
#include <string_view>
#include <vector>

#include "base/check.h"
#include "base/check_op.h"
#include "base/notreached.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "media/base/svc_scalability_mode.h"
#include "media/base/video_codecs.h"
#include "media/capabilities/in_memory_video_decode_stats_db_impl.h"
#include "media/mojo/services/video_decode_perf_history.h"
#include "ui/gfx/geometry/size.h"
#include "xrio/common/persona.h"

namespace xrio {
namespace {

using EncoderProfile = media::VideoEncodeAccelerator::SupportedProfile;

// The GPU vendors whose limits Chrome measured on Windows.
enum class GpuVendor { kAmd, kIntel, kNvidia, kQualcomm, kOther };

// From the vendor id Windows reports: a PCI id, or the ACPI id of Qualcomm's
// GPUs on Windows on Arm.
GpuVendor VendorOf(const PersonaGraphicsGpu& gpu) {
  switch (static_cast<uint32_t>(gpu.vendor_id)) {
    case 0x1002:
      return GpuVendor::kAmd;
    case 0x8086:
      return GpuVendor::kIntel;
    case 0x10de:
      return GpuVendor::kNvidia;
    case 0x5143:
    case 0x4d4f4351:
      return GpuVendor::kQualcomm;
    default:
      return GpuVendor::kOther;
  }
}

// Chrome finds H.264 up to this size even when its probe of the GPU fails, so
// a Persona's H.264 decoder of this size is that fallback.
constexpr gfx::Size kFallbackH264Size(1920, 1088);
constexpr gfx::Size kDecoderMinimum(64, 64);
// Media Foundation's minimum for a codec or vendor Chrome has not measured.
constexpr gfx::Size kEncoderMinimum(32, 32);

gfx::Size ParseResolution(std::string_view resolution) {
  const auto size = ParseFrameSize(resolution);
  // The schema allows only Chrome's ladder of sizes.
  CHECK(size);
  return *size;
}

// The D3D11 profiles each decoder stands for: Chrome reports H.264 Baseline,
// Main and High together, and HEVC Main Still Picture with HEVC Main
// (media/gpu/windows/supported_profile_helpers.cc).
std::vector<media::VideoCodecProfile> DecoderProfiles(std::string_view name) {
  if (name == "h264") {
    return {media::H264PROFILE_BASELINE, media::H264PROFILE_MAIN,
            media::H264PROFILE_HIGH};
  }
  if (name == "vp9Profile0") {
    return {media::VP9PROFILE_PROFILE0};
  }
  if (name == "vp9Profile2") {
    return {media::VP9PROFILE_PROFILE2};
  }
  if (name == "av1Main") {
    return {media::AV1PROFILE_PROFILE_MAIN};
  }
  if (name == "av1High") {
    return {media::AV1PROFILE_PROFILE_HIGH};
  }
  if (name == "av1Professional") {
    return {media::AV1PROFILE_PROFILE_PRO};
  }
  if (name == "hevcMain") {
    return {media::HEVCPROFILE_MAIN, media::HEVCPROFILE_MAIN_STILL_PICTURE};
  }
  if (name == "hevcMain10") {
    return {media::HEVCPROFILE_MAIN10};
  }
  CHECK_EQ(name, "hevcRangeExtensions");
  return {media::HEVCPROFILE_REXT};
}

// The smallest frame Chrome decodes in hardware (GetMinResolutionForVendor).
gfx::Size DecoderMinimum(GpuVendor vendor, media::VideoCodec codec) {
  switch (vendor) {
    case GpuVendor::kNvidia:
      switch (codec) {
        case media::VideoCodec::kVP9:
        case media::VideoCodec::kAV1:
          return gfx::Size(128, 128);
        case media::VideoCodec::kHEVC:
          return gfx::Size(144, 144);
        default:
          return kDecoderMinimum;
      }
    case GpuVendor::kQualcomm:
      return gfx::Size(96, 96);
    default:
      return kDecoderMinimum;
  }
}

// D3D11VideoDecoder::GetSupportedVideoDecoderConfigs: each profile from its
// smallest frame to its largest landscape size, and again to the portrait
// flip of that size where the GPU decodes it.
media::SupportedVideoDecoderConfigs VideoDecoders(const Persona& persona) {
  const auto vendor = VendorOf(persona.graphics.gpu);
  auto decoders = persona.media.video_decoders;
  if (std::ranges::none_of(decoders, [](const auto& decoder) {
        return decoder.profile == "h264";
      })) {
    decoders.push_back(
        {.profile = "h264", .max_resolution = kFallbackH264Size.ToString()});
  }
  media::SupportedVideoDecoderConfigs configs;
  for (const auto& decoder : decoders) {
    const auto largest = ParseResolution(decoder.max_resolution);
    const gfx::Size flipped(largest.height(), largest.width());
    const bool fallback =
        decoder.profile == "h264" && largest == kFallbackH264Size;
    for (const auto profile : DecoderProfiles(decoder.profile)) {
      const auto smallest =
          fallback ? kDecoderMinimum
                   : DecoderMinimum(
                         vendor, media::VideoCodecProfileToVideoCodec(profile));
      configs.emplace_back(profile, profile, smallest, largest,
                           /*allow_encrypted=*/false,
                           /*require_encrypted=*/false);
      if (decoder.portrait && flipped != largest) {
        configs.emplace_back(profile, profile, smallest, flipped,
                             /*allow_encrypted=*/false,
                             /*require_encrypted=*/false);
      }
    }
  }
  return configs;
}

media::VideoCodecProfile EncoderProfileFor(std::string_view name) {
  if (name == "h264Baseline") {
    return media::H264PROFILE_BASELINE;
  }
  if (name == "h264Main") {
    return media::H264PROFILE_MAIN;
  }
  if (name == "h264High") {
    return media::H264PROFILE_HIGH;
  }
  if (name == "vp8") {
    return media::VP8PROFILE_ANY;
  }
  if (name == "vp9Profile0") {
    return media::VP9PROFILE_PROFILE0;
  }
  if (name == "av1Main") {
    return media::AV1PROFILE_PROFILE_MAIN;
  }
  CHECK_EQ(name, "hevcMain");
  return media::HEVCPROFILE_MAIN;
}

// The smallest frame each vendor's Media Foundation encoder takes, as Chrome
// measured them (GetMinResolution in mf_video_encoder_util.cc). Chrome
// enumerates no VP8 encoder on Windows, so VP8 has no measurement.
gfx::Size EncoderMinimum(GpuVendor vendor, media::VideoCodec codec) {
  switch (codec) {
    case media::VideoCodec::kH264:
      switch (vendor) {
        case GpuVendor::kAmd:
          return gfx::Size(128, 128);
        case GpuVendor::kIntel:
          return gfx::Size(18, 18);
        case GpuVendor::kNvidia:
          return gfx::Size(146, 50);
        case GpuVendor::kQualcomm:
          return gfx::Size(96, 96);
        case GpuVendor::kOther:
          return kEncoderMinimum;
      }
      NOTREACHED();
    case media::VideoCodec::kHEVC:
      switch (vendor) {
        case GpuVendor::kAmd:
          return gfx::Size(130, 128);
        case GpuVendor::kIntel:
          return gfx::Size(66, 114);
        case GpuVendor::kNvidia:
          return gfx::Size(130, 34);
        case GpuVendor::kQualcomm:
          return gfx::Size(96, 96);
        case GpuVendor::kOther:
          return kEncoderMinimum;
      }
      NOTREACHED();
    case media::VideoCodec::kVP9:
      switch (vendor) {
        case GpuVendor::kAmd:
        case GpuVendor::kNvidia:
          return gfx::Size(66, 66);
        case GpuVendor::kIntel:
          return gfx::Size(66, 120);
        case GpuVendor::kQualcomm:
        case GpuVendor::kOther:
          return kEncoderMinimum;
      }
      NOTREACHED();
    case media::VideoCodec::kAV1:
      switch (vendor) {
        case GpuVendor::kAmd:
        case GpuVendor::kIntel:
          return gfx::Size(114, 82);
        case GpuVendor::kNvidia:
          return gfx::Size(130, 66);
        case GpuVendor::kQualcomm:
          return gfx::Size(256, 128);
        case GpuVendor::kOther:
          return kEncoderMinimum;
      }
      NOTREACHED();
    default:
      return kEncoderMinimum;
  }
}

// MediaFoundationVideoEncoderSharedState: each encoder at its largest frame
// and frame rate, with constant and variable bitrates, external rate control
// for H.264, HEVC, VP9 and AV1, one temporal layer, and a copy with its
// largest frame transposed for portrait frames, whose smallest frame Chrome
// leaves as it is. Chrome enumerates no VP8 encoder on Windows; a Persona's
// gets the same rule, and so no external rate control.
media::VideoEncodeAccelerator::SupportedProfiles VideoEncoders(
    const Persona& persona) {
  const auto vendor = VendorOf(persona.graphics.gpu);
  media::VideoEncodeAccelerator::SupportedProfiles profiles;
  for (const auto& encoder : persona.media.video_encoders) {
    const auto profile = EncoderProfileFor(encoder.profile);
    const auto codec = media::VideoCodecProfileToVideoCodec(profile);
    uint8_t rate_control_modes = media::VideoEncodeAccelerator::kConstantMode |
                                 media::VideoEncodeAccelerator::kVariableMode;
    if (codec == media::VideoCodec::kH264 ||
        codec == media::VideoCodec::kHEVC || codec == media::VideoCodec::kVP9 ||
        codec == media::VideoCodec::kAV1) {
      rate_control_modes |= media::VideoEncodeAccelerator::kExternalMode;
    }
    EncoderProfile landscape(
        profile,
        gfx::Size(static_cast<int>(encoder.max_width),
                  static_cast<int>(encoder.max_height)),
        static_cast<uint32_t>(encoder.max_framerate),
        /*max_framerate_denominator=*/1,
        static_cast<media::VideoEncodeAccelerator::SupportedRateControlMode>(
            rate_control_modes),
        {media::SVCScalabilityMode::kL1T1});
    landscape.min_resolution = EncoderMinimum(vendor, codec);
    EncoderProfile portrait(landscape);
    portrait.max_resolution.Transpose();
    profiles.push_back(landscape);
    profiles.push_back(portrait);
  }
  return profiles;
}

// Windows 11 22H2 and later decode xHE-AAC (GpuMojoMediaClientWin), which
// Client Hints report as platform version 15 or higher.
bool DecodesXheAac(const PersonaOperatingSystem& operating_system) {
  const auto parts =
      base::SplitStringPiece(operating_system.platform_version, ".",
                             base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  int major = 0;
  return !parts.empty() && base::StringToInt(parts[0], &major) && major >= 15;
}

}  // namespace

std::optional<SessionMedia> SessionMediaFor(const Persona& persona) {
  if (persona.operating_system.name != "windows") {
    return std::nullopt;
  }
  SessionMedia session_media;
  session_media.video_decoders = VideoDecoders(persona);
  session_media.video_encoders = VideoEncoders(persona);
  session_media.xhe_aac = DecodesXheAac(persona.operating_system);
  return session_media;
}

std::unique_ptr<media::VideoDecodePerfHistory> CreateSessionDecodeHistory() {
  return std::make_unique<media::VideoDecodePerfHistory>(
      std::make_unique<media::InMemoryVideoDecodeStatsDBImpl>(
          /*seed_db_provider=*/nullptr));
}

}  // namespace xrio

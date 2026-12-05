// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. The browser derives from a Session's Persona
// what Chrome on Windows's GPU process reports, and the Session's renderers
// answer from it in place of the host's GPU.
#include <array>
#include <memory>
#include <optional>
#include <random>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "base/command_line.h"
#include "base/strings/string_split.h"
#include "base/test/scoped_command_line.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "media/base/video_codecs.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/gfx/geometry/size.h"
#include "xrio/browser/session_media.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_media.h"

namespace content {
namespace {

constexpr double kAmd = 0x1002;
constexpr double kIntel = 0x8086;
constexpr double kNvidia = 0x10de;
constexpr double kQualcomm = 0x4d4f4351;
// Qualcomm's PCI id, which Windows reports for some of its GPUs.
constexpr double kQualcommPci = 0x5143;
// A vendor whose limits Chrome has not measured.
constexpr double kUnmeasuredVendor = 0x1234;

// A Windows 11 laptop with an Intel GPU and no hardware encoder. Each test
// changes what it checks.
xrio::Persona WindowsLaptop() {
  xrio::Persona persona;
  persona.operating_system = {.name = "windows",
                              .platform_version = "19.0.0",
                              .architecture = "x86",
                              .bitness = "64"};
  persona.graphics.gpu.vendor_id = kIntel;
  persona.media.video_decoders = {
      {.profile = "h264", .max_resolution = "4096x2304", .portrait = true},
      {.profile = "vp9Profile0", .max_resolution = "8192x8192"},
      {.profile = "hevcMain", .max_resolution = "8192x4352", .portrait = true}};
  return persona;
}

xrio::SessionMedia MediaFor(const xrio::Persona& persona) {
  const auto session_media = xrio::SessionMediaFor(persona);
  CHECK(session_media);
  return *session_media;
}

// What a test can compare of an encoder profile, which has no operator==.
auto EncoderFields(const media::VideoEncodeAccelerator::SupportedProfile& e) {
  return std::tie(e.profile, e.min_resolution, e.max_resolution,
                  e.max_framerate_numerator, e.max_framerate_denominator,
                  e.rate_control_modes, e.scalability_modes,
                  e.is_software_codec);
}

// What a Session's renderer reads from the switches the browser writes.
std::optional<xrio::SessionMedia> ReadInRenderer(
    const xrio::SessionMedia& session) {
  base::test::ScopedCommandLine command_line;
  auto& process = *command_line.GetProcessCommandLine();
  process.AppendSwitchASCII("type", "renderer");
  xrio::AppendSessionMediaSwitches(session, process);
  return xrio::GetSessionMedia();
}

TEST(SessionMediaTest, DecodersAreTheGpusFromItsVendorsSmallestFrame) {
  const auto session = MediaFor(WindowsLaptop());
  // H.264 covers Baseline, Main and High, from 64 pixels a side to the
  // largest size, landscape or, where the GPU decodes it, portrait.
  for (const auto profile :
       {media::H264PROFILE_BASELINE, media::H264PROFILE_MAIN,
        media::H264PROFILE_HIGH}) {
    EXPECT_TRUE(session.DecodesInHardware(profile, gfx::Size(64, 64)));
    EXPECT_FALSE(session.DecodesInHardware(profile, gfx::Size(63, 63)));
    EXPECT_TRUE(session.DecodesInHardware(profile, gfx::Size(4096, 2304)));
    EXPECT_TRUE(session.DecodesInHardware(profile, gfx::Size(2304, 4096)));
    EXPECT_FALSE(session.DecodesInHardware(profile, gfx::Size(4096, 4096)));
  }
  EXPECT_FALSE(session.DecodesInHardware(media::H264PROFILE_EXTENDED,
                                         gfx::Size(1920, 1080)));
  EXPECT_TRUE(session.DecodesInHardware(media::VP9PROFILE_PROFILE0,
                                        gfx::Size(8192, 8192)));
  EXPECT_FALSE(session.DecodesInHardware(media::VP9PROFILE_PROFILE2,
                                         gfx::Size(1920, 1080)));
  // HEVC Main covers Main Still Picture.
  EXPECT_TRUE(session.DecodesInHardware(media::HEVCPROFILE_MAIN_STILL_PICTURE,
                                        gfx::Size(4352, 8192)));
  EXPECT_FALSE(
      session.DecodesInHardware(media::HEVCPROFILE_MAIN10, gfx::Size(64, 64)));
  EXPECT_FALSE(session.DecodesInHardware(media::AV1PROFILE_PROFILE_MAIN,
                                         gfx::Size(1920, 1080)));
}

TEST(SessionMediaTest, NvidiaAndQualcommDecodeOnlyLargerFrames) {
  auto persona = WindowsLaptop();
  persona.graphics.gpu.vendor_id = kNvidia;
  auto session = MediaFor(persona);
  EXPECT_TRUE(
      session.DecodesInHardware(media::H264PROFILE_HIGH, gfx::Size(64, 64)));
  EXPECT_FALSE(session.DecodesInHardware(media::VP9PROFILE_PROFILE0,
                                         gfx::Size(127, 127)));
  EXPECT_TRUE(session.DecodesInHardware(media::VP9PROFILE_PROFILE0,
                                        gfx::Size(128, 128)));
  EXPECT_FALSE(
      session.DecodesInHardware(media::HEVCPROFILE_MAIN, gfx::Size(143, 143)));
  EXPECT_TRUE(
      session.DecodesInHardware(media::HEVCPROFILE_MAIN, gfx::Size(144, 144)));

  persona.graphics.gpu.vendor_id = kQualcomm;
  session = MediaFor(persona);
  for (const auto profile :
       {media::H264PROFILE_HIGH, media::VP9PROFILE_PROFILE0,
        media::HEVCPROFILE_MAIN}) {
    EXPECT_FALSE(session.DecodesInHardware(profile, gfx::Size(95, 95)));
    EXPECT_TRUE(session.DecodesInHardware(profile, gfx::Size(96, 96)));
  }
}

TEST(SessionMediaTest, H264IsAlwaysDecodedUpTo1080p) {
  // Chrome finds H.264 up to 1920x1088 from 64 pixels a side even when its
  // probe of the GPU fails, whatever the vendor.
  auto persona = WindowsLaptop();
  persona.graphics.gpu.vendor_id = kQualcomm;
  persona.media.video_decoders = {
      {.profile = "vp9Profile0", .max_resolution = "8192x8192"}};
  auto session = MediaFor(persona);
  EXPECT_TRUE(
      session.DecodesInHardware(media::H264PROFILE_MAIN, gfx::Size(64, 64)));
  EXPECT_TRUE(session.DecodesInHardware(media::H264PROFILE_MAIN,
                                        gfx::Size(1920, 1088)));
  EXPECT_FALSE(session.DecodesInHardware(media::H264PROFILE_MAIN,
                                         gfx::Size(1088, 1920)));
  EXPECT_FALSE(
      session.DecodesInHardware(media::VP9PROFILE_PROFILE0, gfx::Size(64, 64)));

  persona.media.video_decoders.push_back(
      {.profile = "h264", .max_resolution = "1920x1088"});
  session = MediaFor(persona);
  EXPECT_TRUE(
      session.DecodesInHardware(media::H264PROFILE_MAIN, gfx::Size(64, 64)));
}

TEST(SessionMediaTest, EncodersAreMediaFoundationsWithTransposedCopies) {
  auto persona = WindowsLaptop();
  persona.media.video_encoders = {{.profile = "h264High",
                                   .max_width = 1920,
                                   .max_height = 1080,
                                   .max_framerate = 60},
                                  {.profile = "vp8",
                                   .max_width = 1920,
                                   .max_height = 1080,
                                   .max_framerate = 30}};
  auto session = MediaFor(persona);
  ASSERT_EQ(session.video_encoders.size(), 4u);
  const auto& h264 = session.video_encoders[0];
  EXPECT_EQ(h264.profile, media::H264PROFILE_HIGH);
  // Intel's measured minimum for H.264.
  EXPECT_EQ(h264.min_resolution, gfx::Size(18, 18));
  EXPECT_EQ(h264.max_resolution, gfx::Size(1920, 1080));
  EXPECT_EQ(h264.max_framerate_numerator, 60u);
  EXPECT_EQ(h264.max_framerate_denominator, 1u);
  EXPECT_EQ(h264.rate_control_modes,
            media::VideoEncodeAccelerator::kConstantMode |
                media::VideoEncodeAccelerator::kVariableMode |
                media::VideoEncodeAccelerator::kExternalMode);
  EXPECT_EQ(h264.scalability_modes, std::vector<media::SVCScalabilityMode>{
                                        media::SVCScalabilityMode::kL1T1});
  EXPECT_FALSE(h264.is_software_codec);
  const auto& portrait = session.video_encoders[1];
  EXPECT_EQ(portrait.profile, media::H264PROFILE_HIGH);
  EXPECT_EQ(portrait.min_resolution, gfx::Size(18, 18));
  EXPECT_EQ(portrait.max_resolution, gfx::Size(1080, 1920));
  const auto& vp8 = session.video_encoders[2];
  EXPECT_EQ(vp8.profile, media::VP8PROFILE_ANY);
  EXPECT_EQ(vp8.min_resolution, gfx::Size(32, 32));
  EXPECT_EQ(vp8.rate_control_modes,
            media::VideoEncodeAccelerator::kConstantMode |
                media::VideoEncodeAccelerator::kVariableMode);

  // NVIDIA's smallest HEVC frame is not square. Chrome transposes only the
  // portrait copy's largest frame, so both copies start at 130x34.
  persona.graphics.gpu.vendor_id = kNvidia;
  persona.media.video_encoders = {{.profile = "hevcMain",
                                   .max_width = 4096,
                                   .max_height = 2304,
                                   .max_framerate = 30}};
  session = MediaFor(persona);
  ASSERT_EQ(session.video_encoders.size(), 2u);
  EXPECT_EQ(session.video_encoders[0].min_resolution, gfx::Size(130, 34));
  EXPECT_EQ(session.video_encoders[0].max_resolution, gfx::Size(4096, 2304));
  EXPECT_EQ(session.video_encoders[1].min_resolution, gfx::Size(130, 34));
  EXPECT_EQ(session.video_encoders[1].max_resolution, gfx::Size(2304, 4096));
}

TEST(SessionMediaTest, XheAacNeedsWindows11Version22H2) {
  auto persona = WindowsLaptop();
  for (const auto& [platform_version, decodes] :
       std::vector<std::pair<std::string, bool>>{{"10.0.0", false},
                                                 {"14.0.0", false},
                                                 {"15.0.0", true},
                                                 {"19.0.0", true}}) {
    persona.operating_system.platform_version = platform_version;
    EXPECT_EQ(MediaFor(persona).xhe_aac, decodes) << platform_version;
  }
}

TEST(SessionMediaTest, OtherOperatingSystemsKeepTheHostsCodecs) {
  auto persona = WindowsLaptop();
  persona.operating_system.name = "macos";
  EXPECT_FALSE(xrio::SessionMediaFor(persona));
}

TEST(SessionMediaTest, RenderersReadWhatTheBrowserPasses) {
  auto persona = WindowsLaptop();
  persona.graphics.gpu.vendor_id = kNvidia;
  persona.media.video_encoders = {{.profile = "av1Main",
                                   .max_width = 8192,
                                   .max_height = 8192,
                                   .max_framerate = 30}};
  const auto session = MediaFor(persona);
  base::test::ScopedCommandLine command_line;
  auto& process = *command_line.GetProcessCommandLine();
  xrio::AppendSessionMediaSwitches(session, process);
  // Only a renderer reads them.
  EXPECT_FALSE(xrio::GetSessionMedia());

  process.AppendSwitchASCII("type", "renderer");
  const auto read = xrio::GetSessionMedia();
  ASSERT_TRUE(read);
  EXPECT_EQ(read->video_decoders, session.video_decoders);
  ASSERT_EQ(read->video_encoders.size(), session.video_encoders.size());
  for (size_t i = 0; i < session.video_encoders.size(); ++i) {
    EXPECT_EQ(EncoderFields(read->video_encoders[i]),
              EncoderFields(session.video_encoders[i]));
  }
  EXPECT_TRUE(read->xhe_aac);

  // The browser writes these, so a value that does not parse stands for no
  // Session rather than a part of one.
  process.AppendSwitchASCII(xrio::kSessionVideoDecodersSwitch, "1:2:64x64");
  EXPECT_FALSE(xrio::GetSessionMedia());
  // So does a decoder Chrome would not report: a range that runs backwards,
  // in profiles or in sizes.
  process.AppendSwitchASCII(xrio::kSessionVideoDecodersSwitch,
                            "3:1:64x64:4096x4096");
  EXPECT_FALSE(xrio::GetSessionMedia());
  process.AppendSwitchASCII(xrio::kSessionVideoDecodersSwitch,
                            "1:1:4096x4096:64x64");
  EXPECT_FALSE(xrio::GetSessionMedia());
  process.AppendSwitchASCII(xrio::kSessionVideoDecodersSwitch,
                            "1:1:64x64:4096x4096");
  EXPECT_TRUE(xrio::GetSessionMedia());
}

// The schema's decoder and encoder profiles and decoder sizes, and every GPU
// vendor the derivation tells apart, with one it does not.
constexpr auto kDecoderProfiles = std::to_array<std::string_view>(
    {"h264", "vp9Profile0", "vp9Profile2", "av1Main", "av1High",
     "av1Professional", "hevcMain", "hevcMain10", "hevcRangeExtensions"});
constexpr auto kDecoderSizes = std::to_array<std::string_view>(
    {"1920x1080", "1920x1088", "2560x1440", "3840x2160", "4096x2160",
     "4096x2304", "4096x4096", "7680x4320", "8192x4352", "8192x8192",
     "16384x16384"});
constexpr auto kEncoderProfiles = std::to_array<std::string_view>(
    {"h264Baseline", "h264Main", "h264High", "vp8", "vp9Profile0", "av1Main",
     "hevcMain"});
constexpr auto kVendors = std::to_array<double>(
    {kAmd, kIntel, kNvidia, kQualcommPci, kQualcomm, kUnmeasuredVendor});

// Every decoder the schema allows, on every vendor, reads back exactly.
TEST(SessionMediaSwitchesTest, EverySchemaDecoderReadsBackExactly) {
  for (const auto vendor : kVendors) {
    for (const auto profile : kDecoderProfiles) {
      for (const auto size : kDecoderSizes) {
        for (const bool portrait : {false, true}) {
          auto persona = WindowsLaptop();
          persona.graphics.gpu.vendor_id = vendor;
          persona.media.video_decoders = {{.profile = std::string(profile),
                                           .max_resolution = std::string(size),
                                           .portrait = portrait}};
          const auto session = MediaFor(persona);
          const auto read = ReadInRenderer(session);
          ASSERT_TRUE(read) << profile << " " << size;
          EXPECT_EQ(read->video_decoders, session.video_decoders)
              << vendor << " " << profile << " " << size << " " << portrait;
        }
      }
    }
  }
}

// Encoders drawn at random within the schema's bounds read back exactly. The
// seed is fixed, so a failure repeats.
TEST(SessionMediaSwitchesTest, RandomSchemaEncodersReadBackExactly) {
  std::minstd_rand random(229);
  const auto pick = [&](int minimum, int maximum) {
    return std::uniform_int_distribution<int>(minimum, maximum)(random);
  };
  for (int run = 0; run < 500; ++run) {
    auto persona = WindowsLaptop();
    persona.graphics.gpu.vendor_id =
        kVendors[pick(0, static_cast<int>(kVendors.size()) - 1)];
    persona.media.video_encoders.clear();
    for (int count = pick(0, 32); count > 0; --count) {
      persona.media.video_encoders.push_back(
          {.profile = std::string(kEncoderProfiles[pick(
               0, static_cast<int>(kEncoderProfiles.size()) - 1)]),
           .max_width = static_cast<double>(pick(1, 32768)),
           .max_height = static_cast<double>(pick(1, 32768)),
           .max_framerate = static_cast<double>(pick(1, 960))});
    }
    const auto session = MediaFor(persona);
    const auto read = ReadInRenderer(session);
    ASSERT_TRUE(read) << "run " << run;
    ASSERT_EQ(read->video_encoders.size(), session.video_encoders.size());
    for (size_t i = 0; i < session.video_encoders.size(); ++i) {
      EXPECT_EQ(EncoderFields(read->video_encoders[i]),
                EncoderFields(session.video_encoders[i]))
          << "run " << run << ", encoder " << i;
    }
  }
}

// Whatever the switches hold, a renderer reads every entry or none, so a
// malformed value never leaves a part of a Session, and never crashes.
TEST(SessionMediaSwitchesTest, AnySwitchTextReadsAllOrNothing) {
  const auto entries = [](std::string_view text) {
    return base::SplitStringPiece(text, ",", base::KEEP_WHITESPACE,
                                  base::SPLIT_WANT_NONEMPTY)
        .size();
  };
  const auto read = [&](const std::string& decoders,
                        const std::string& encoders) {
    base::test::ScopedCommandLine command_line;
    auto& process = *command_line.GetProcessCommandLine();
    process.AppendSwitchASCII("type", "renderer");
    process.AppendSwitchASCII(xrio::kSessionVideoDecodersSwitch, decoders);
    process.AppendSwitchASCII(xrio::kSessionVideoEncodersSwitch, encoders);
    if (const auto session = xrio::GetSessionMedia()) {
      EXPECT_EQ(session->video_decoders.size(), entries(decoders)) << decoders;
      EXPECT_EQ(session->video_encoders.size(), entries(encoders)) << encoders;
    }
  };

  auto persona = WindowsLaptop();
  persona.media.video_encoders = {{.profile = "h264High",
                                   .max_width = 3840,
                                   .max_height = 2160,
                                   .max_framerate = 30}};
  base::CommandLine browser(base::CommandLine::NO_PROGRAM);
  xrio::AppendSessionMediaSwitches(MediaFor(persona), browser);
  const auto decoders =
      browser.GetSwitchValueASCII(xrio::kSessionVideoDecodersSwitch);
  const auto encoders =
      browser.GetSwitchValueASCII(xrio::kSessionVideoEncodersSwitch);
  constexpr std::string_view kAlphabet = "0123456789x:/+,- ";
  // Every deletion and substitution of one character of real values.
  for (const bool in_decoders : {true, false}) {
    const auto& value = in_decoders ? decoders : encoders;
    for (size_t i = 0; i < value.size(); ++i) {
      auto changed = value;
      changed.erase(i, 1);
      in_decoders ? read(changed, encoders) : read(decoders, changed);
      for (const char replacement : kAlphabet) {
        changed = value;
        changed[i] = replacement;
        in_decoders ? read(changed, encoders) : read(decoders, changed);
      }
    }
  }
  // And text drawn at random from the same characters.
  std::minstd_rand random(229);
  for (int run = 0; run < 2000; ++run) {
    std::string text(std::uniform_int_distribution<int>(0, 48)(random), ' ');
    for (auto& character : text) {
      character = kAlphabet[std::uniform_int_distribution<size_t>(
          0, kAlphabet.size() - 1)(random)];
    }
    read(text, encoders);
    read(decoders, text);
  }
}

class SessionMediaSettingsTest : public testing::Test {
 private:
  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionMediaSettingsTest, OnlyWindowsSessionsGetTheSwitches) {
  const auto renderer_of = [](const BrowserContext& context) {
    base::CommandLine renderer(base::CommandLine::NO_PROGRAM);
    xrio::SessionSettings::AppendMediaSwitches(context, renderer);
    return renderer;
  };
  const auto session = [](xrio::Persona persona) {
    auto context = std::make_unique<TestBrowserContext>();
    xrio::SessionSettings::Attach(
        *context, std::make_unique<xrio::SessionSettings>(
                      xrio::AdmittedPersona{std::move(persona),
                                            xrio::SessionWindowGeometry()},
                      std::nullopt, std::nullopt));
    return context;
  };

  const auto windows = session(WindowsLaptop());
  const auto renderer = renderer_of(*windows);
  EXPECT_TRUE(renderer.HasSwitch(xrio::kSessionVideoDecodersSwitch));
  EXPECT_TRUE(renderer.HasSwitch(xrio::kSessionVideoEncodersSwitch));
  EXPECT_TRUE(renderer.HasSwitch(xrio::kSessionXheAacSwitch));

  auto mac_persona = WindowsLaptop();
  mac_persona.operating_system.name = "macos";
  const auto mac = session(std::move(mac_persona));
  EXPECT_TRUE(renderer_of(*mac).GetSwitches().empty());

  TestBrowserContext ordinary;
  EXPECT_TRUE(renderer_of(ordinary).GetSwitches().empty());
}

}  // namespace
}  // namespace content

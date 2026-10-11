// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. The browser gives each Session renderer its
// Persona's kinds of media device, and the renderer lists devices and refuses
// device capture by them instead of the host's.
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/command_line.h"
#include "base/test/scoped_command_line.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_media_devices.h"

namespace content {
namespace {

// Stands for blink::WebMediaDeviceInfo, an entry of a renderer's device list.
struct Device {
  std::string device_id;
  std::string label;
  std::string group_id;
  bool operator==(const Device&) const = default;
};
using Enumeration = std::vector<std::vector<Device>>;

std::unique_ptr<TestBrowserContext> CreateSessionContext(
    xrio::PersonaMediaDevices devices) {
  xrio::Persona persona;
  persona.media_devices = devices;
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    std::move(persona), xrio::SessionWindowGeometry(),
                    std::nullopt, std::nullopt));
  return context;
}

class SessionMediaDevicesTest : public testing::Test {
 private:
  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionMediaDevicesTest, RenderersGetThePersonasKinds) {
  const auto laptop = CreateSessionContext(
      {.audio_input = true, .video_input = true, .audio_output = true});
  base::CommandLine renderer(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendMediaDevicesSwitch(*laptop, renderer);
  EXPECT_EQ(renderer.GetSwitchValueASCII(xrio::kSessionMediaDevicesSwitch),
            "audioinput,videoinput,audiooutput");

  const auto desktop = CreateSessionContext({.audio_output = true});
  renderer = base::CommandLine(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendMediaDevicesSwitch(*desktop, renderer);
  EXPECT_EQ(renderer.GetSwitchValueASCII(xrio::kSessionMediaDevicesSwitch),
            "audiooutput");

  // A Session without devices still gets the switch, so that its renderer
  // lists none rather than the host's.
  const auto none = CreateSessionContext({});
  renderer = base::CommandLine(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendMediaDevicesSwitch(*none, renderer);
  EXPECT_TRUE(renderer.HasSwitch(xrio::kSessionMediaDevicesSwitch));
  EXPECT_EQ(renderer.GetSwitchValueASCII(xrio::kSessionMediaDevicesSwitch), "");

  TestBrowserContext ordinary;
  renderer = base::CommandLine(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendMediaDevicesSwitch(ordinary, renderer);
  EXPECT_TRUE(renderer.GetSwitches().empty());
}

// The renderer of a Session with a microphone and speakers, on a host with a
// camera and speakers. Without permission the browser sends the first host
// device of each kind, blank.
TEST(SessionMediaDevicesRendererTest, ListsOneBlankEntryPerKindItHas) {
  const Enumeration host = {{}, {{"", "", ""}}, {{"", "", ""}}};
  const std::vector<int> no_capabilities;
  base::test::ScopedCommandLine command_line;
  auto& process = *command_line.GetProcessCommandLine();
  process.AppendSwitchASCII(xrio::kSessionMediaDevicesSwitch,
                            "audioinput,audiooutput");

  // Only a renderer reads the switch; other processes keep the host's list.
  auto enumeration = host;
  auto video_capabilities = no_capabilities;
  auto audio_capabilities = no_capabilities;
  xrio::PresentSessionMediaDevices(enumeration, video_capabilities,
                                   audio_capabilities);
  EXPECT_EQ(enumeration, host);

  process.AppendSwitchASCII("type", "renderer");
  xrio::PresentSessionMediaDevices(enumeration, video_capabilities,
                                   audio_capabilities);
  EXPECT_EQ(enumeration, (Enumeration{{{"", "", ""}}, {}, {{"", "", ""}}}));

  // With permission the browser sends every host device with its label, and
  // the capabilities of each input; the Session still lists only its own
  // blank entries, without capabilities.
  enumeration = {{{"mic-1", "Microphone", "g1"}, {"mic-2", "Headset", "g2"}},
                 {{"cam", "Camera", "g1"}},
                 {}};
  video_capabilities = {1};
  audio_capabilities = {1, 2};
  xrio::PresentSessionMediaDevices(enumeration, video_capabilities,
                                   audio_capabilities);
  EXPECT_EQ(enumeration, (Enumeration{{{"", "", ""}}, {}, {{"", "", ""}}}));
  EXPECT_TRUE(video_capabilities.empty());
  EXPECT_TRUE(audio_capabilities.empty());

  // A renderer of a context without a Persona keeps what the browser sends,
  // capabilities included.
  process.RemoveSwitch(xrio::kSessionMediaDevicesSwitch);
  const Enumeration labelled = {
      {{"mic-1", "Microphone", "g1"}, {"mic-2", "Headset", "g2"}},
      {{"cam", "Camera", "g1"}},
      {}};
  enumeration = labelled;
  video_capabilities = {1};
  audio_capabilities = {1, 2};
  xrio::PresentSessionMediaDevices(enumeration, video_capabilities,
                                   audio_capabilities);
  EXPECT_EQ(enumeration, labelled);
  EXPECT_EQ(video_capabilities, std::vector<int>{1});
  EXPECT_EQ(audio_capabilities, (std::vector<int>{1, 2}));
}

TEST(SessionMediaDevicesRendererTest, RefusesEveryDeviceCaptureRequest) {
  using xrio::GetSessionCaptureRefusal;
  using xrio::SessionCaptureRefusal;
  base::test::ScopedCommandLine command_line;
  auto& process = *command_line.GetProcessCommandLine();
  process.AppendSwitchASCII("type", "renderer");
  EXPECT_EQ(GetSessionCaptureRefusal(true, true), std::nullopt);

  process.AppendSwitchASCII(xrio::kSessionMediaDevicesSwitch,
                            "audioinput,audiooutput");
  EXPECT_EQ(GetSessionCaptureRefusal(true, false),
            SessionCaptureRefusal::kDenied);
  EXPECT_EQ(GetSessionCaptureRefusal(false, true),
            SessionCaptureRefusal::kNotFound);
  EXPECT_EQ(GetSessionCaptureRefusal(true, true),
            SessionCaptureRefusal::kNotFound);
  // Screen capture asks for no device, and keeps Chrome's own handling.
  EXPECT_EQ(GetSessionCaptureRefusal(false, false), std::nullopt);

  process.AppendSwitchASCII(xrio::kSessionMediaDevicesSwitch, "");
  EXPECT_EQ(GetSessionCaptureRefusal(true, false),
            SessionCaptureRefusal::kNotFound);
  EXPECT_EQ(GetSessionCaptureRefusal(false, true),
            SessionCaptureRefusal::kNotFound);
}

}  // namespace
}  // namespace content

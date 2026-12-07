// SPDX-License-Identifier: AGPL-3.0-only
// Included after Chromium's Web Audio device fixture, whose host device is
// 44.1 kHz stereo with 128-frame buffers.
#include <string>

#include "base/test/scoped_command_line.h"
#include "build/build_config.h"
#include "xrio/common/session_audio.h"
#include "xrio/common/session_platform.h"

namespace content {

namespace {

constexpr auto kInteractive = blink::WebAudioLatencyHint::kCategoryInteractive;
constexpr auto kBalanced = blink::WebAudioLatencyHint::kCategoryBalanced;
constexpr auto kPlayback = blink::WebAudioLatencyHint::kCategoryPlayback;

}  // namespace

class SessionWebAudioDeviceTest : public RendererWebAudioDeviceImplTest {
 protected:
  // Gives this process the switches a Session's renderer starts with.
  void StartAsSessionRenderer(const std::string& platform,
                              const std::string& device,
                              const std::string& output_latency) {
    auto& command_line = *command_line_.GetProcessCommandLine();
    command_line.AppendSwitchASCII("type", "renderer");
    command_line.AppendSwitchASCII(xrio::kSessionPlatformSwitch, platform);
    command_line.AppendSwitchASCII(xrio::kSessionAudioDeviceSwitch, device);
    command_line.AppendSwitchASCII(xrio::kSessionAudioOutputLatencySwitch,
                                   output_latency);
  }

  int FramesPerBuffer(
      blink::WebAudioLatencyHint::AudioContextLatencyCategory category) {
    SetupDevice(blink::WebAudioLatencyHint(category));
    return webaudio_device_->FramesPerBuffer();
  }

  // Expects a context with `latency_hint` to render with `latency` as its
  // delay when the host's device reports 3 ms.
  void ExpectOutputLatency(const blink::WebAudioLatencyHint& latency_hint,
                           base::TimeDelta latency) {
    SetupDevice(latency_hint);
    EXPECT_CALL(*this, Render(latency, _, _, _));
    auto bus = media::AudioBus::Create(1, webaudio_device_->FramesPerBuffer());
    webaudio_device_->Render(base::Milliseconds(3), base::TimeTicks::Now(), {},
                             bus.get());
    testing::Mock::VerifyAndClearExpectations(this);
  }

  base::test::ScopedCommandLine command_line_;
};

TEST_F(SessionWebAudioDeviceTest, PresentsTheSessionsDevice) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,6,480",
                         "48,40,48");
  SetupDevice(blink::WebAudioLatencyHint(kInteractive));

  EXPECT_EQ(webaudio_device_->SampleRate(), 48000);
  EXPECT_EQ(webaudio_device_->MaxChannelCount(), 6);
  EXPECT_EQ(webaudio_device_->FramesPerBuffer(), 480);
}

// Chrome gives a silent sink parameters from no device, so a Session's device
// does not replace them.
TEST_F(SessionWebAudioDeviceTest, LeavesASilentSinksParameters) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "44100,6,441",
                         "48,40,48");
  SetupDevice(blink::WebAudioSinkDescriptor(kFrameToken));

  EXPECT_EQ(webaudio_device_->SampleRate(), 48000);
}

// Windows keeps the period for the balanced hint and rounds 20 ms up to whole
// periods for playback; Linux uses 10 ms and a power of two.
TEST_F(SessionWebAudioDeviceTest, SizesBuffersAsChromeOnWindows) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "44100,2,441",
                         "30,23,39");
  EXPECT_EQ(FramesPerBuffer(kInteractive), 441);
  EXPECT_EQ(FramesPerBuffer(kBalanced), 441);
  EXPECT_EQ(FramesPerBuffer(kPlayback), 882);
}

TEST_F(SessionWebAudioDeviceTest, SizesBuffersAsChromeOnWindowsForAnyPeriod) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,2,512",
                         "45,37,61");
  EXPECT_EQ(FramesPerBuffer(kInteractive), 512);
  EXPECT_EQ(FramesPerBuffer(kBalanced), 512);
  EXPECT_EQ(FramesPerBuffer(kPlayback), 1024);
}

// A context that asks for its own sample rate keeps it, and its buffers come
// from the Session's period at that rate.
TEST_F(SessionWebAudioDeviceTest, SizesBuffersForAContextsOwnRate) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,6,480",
                         "48,40,48");
  context_sample_rate_ = 44100;
  SetupDevice(blink::WebAudioLatencyHint(kInteractive));
  EXPECT_EQ(webaudio_device_->SampleRate(), 44100);
  EXPECT_EQ(webaudio_device_->MaxChannelCount(), 6);
  EXPECT_EQ(FramesPerBuffer(kInteractive), 441);
  EXPECT_EQ(FramesPerBuffer(kBalanced), 441);
  EXPECT_EQ(FramesPerBuffer(kPlayback), 882);
}

// Chrome on macOS sizes these hints as it does on Linux. A Session presenting
// another system than Windows takes the size the host's build chose, which is
// macOS's only where the host is not Windows; if a Windows build ever presents
// a Persona, SessionWebAudioBufferSize must compute that size itself.
#if !BUILDFLAG(IS_WIN)
TEST_F(SessionWebAudioDeviceTest, SizesBuffersAsChromeOnTheMac) {
  StartAsSessionRenderer(xrio::kMacNavigatorPlatform, "44100,2,512",
                         "14,14,22");
  EXPECT_EQ(FramesPerBuffer(kInteractive), 512);
  EXPECT_EQ(FramesPerBuffer(kBalanced), 441);
  EXPECT_EQ(FramesPerBuffer(kPlayback), 1024);
}
#endif

// With the period as the device's only one, an exact hint gets the period, or
// whole periods, as on Windows; with no smallest period it would round up
// to 128-frame steps.
TEST_F(SessionWebAudioDeviceTest, SizesExactHintsInWholePeriods) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,2,512",
                         "45,37,61");
  SetupDevice(blink::WebAudioLatencyHint(0.001));
  EXPECT_EQ(webaudio_device_->FramesPerBuffer(), 512);
  SetupDevice(blink::WebAudioLatencyHint(0.05));
  EXPECT_EQ(webaudio_device_->FramesPerBuffer(), 2560);
}

TEST_F(SessionWebAudioDeviceTest, ReportsTheSessionsOutputLatencyForItsHint) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,2,480",
                         "48,40,56");
  ExpectOutputLatency(blink::WebAudioLatencyHint(kInteractive),
                      base::Milliseconds(48));
  ExpectOutputLatency(blink::WebAudioLatencyHint(kBalanced),
                      base::Milliseconds(40));
  ExpectOutputLatency(blink::WebAudioLatencyHint(kPlayback),
                      base::Milliseconds(56));
  // A Persona holds no exact hint, which reports the default hint's.
  ExpectOutputLatency(blink::WebAudioLatencyHint(0.005),
                      base::Milliseconds(48));
}

// A context without an output device keeps the delay of its silent sink,
// which Chrome computes the same way on every platform.
TEST_F(SessionWebAudioDeviceTest, KeepsTheSilentSinksDelay) {
  StartAsSessionRenderer(xrio::kWindowsNavigatorPlatform, "48000,2,480",
                         "48,40,56");
  SetupDevice(blink::WebAudioSinkDescriptor(kFrameToken));
  EXPECT_CALL(*this, Render(base::Milliseconds(3), _, _, _));
  auto bus = media::AudioBus::Create(1, webaudio_device_->FramesPerBuffer());
  webaudio_device_->Render(base::Milliseconds(3), base::TimeTicks::Now(), {},
                           bus.get());
}

TEST_F(SessionWebAudioDeviceTest, KeepsTheHostsDeviceOutsideASession) {
  SetupDevice(blink::WebAudioLatencyHint(kInteractive));
  EXPECT_EQ(webaudio_device_->SampleRate(), kHardwareSampleRate);
  EXPECT_EQ(webaudio_device_->MaxChannelCount(), 2);
  EXPECT_EQ(webaudio_device_->FramesPerBuffer(), kHardwareBufferSize);

  ExpectOutputLatency(blink::WebAudioLatencyHint(kInteractive),
                      base::Milliseconds(3));
}

}  // namespace content

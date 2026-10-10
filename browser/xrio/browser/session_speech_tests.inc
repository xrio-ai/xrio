// SPDX-License-Identifier: AGPL-3.0-only
// Included after Chromium's controller fixture to use its OS platform adapter.
#include <memory>
#include <utility>
#include <vector>

#include "base/run_loop.h"

#if BUILDFLAG(IS_LINUX)
#include "xrio/browser/speech_connection.h"
#endif

namespace content {

namespace {

struct XrioSpeechDelegateLifetime {
  std::vector<TtsEventType> events;
  int destructions = 0;
};

class XrioSpeechLifetimeDelegate : public UtteranceEventDelegate {
 public:
  explicit XrioSpeechLifetimeDelegate(
      std::shared_ptr<XrioSpeechDelegateLifetime> lifetime);
  ~XrioSpeechLifetimeDelegate() override;
  void OnTtsEvent(TtsUtterance* utterance,
                  TtsEventType event_type,
                  int char_index,
                  int char_length,
                  const std::string& error_message) override;

 private:
  std::shared_ptr<XrioSpeechDelegateLifetime> lifetime_;
};

XrioSpeechLifetimeDelegate::XrioSpeechLifetimeDelegate(
    std::shared_ptr<XrioSpeechDelegateLifetime> lifetime)
    : lifetime_(std::move(lifetime)) {}

XrioSpeechLifetimeDelegate::~XrioSpeechLifetimeDelegate() {
  ++lifetime_->destructions;
}

void XrioSpeechLifetimeDelegate::OnTtsEvent(TtsUtterance* utterance,
                                            TtsEventType event_type,
                                            int char_index,
                                            int char_length,
                                            const std::string& error_message) {
  lifetime_->events.push_back(event_type);
}

}  // namespace

TEST_F(TtsControllerTest,
       XrioDestroyedActiveSpeechClearsGlobalPauseAndAdvances) {
  TestBrowserContext foreign_context;
  auto owner = CreateUtteranceImpl();
  owner->SetShouldClearQueue(false);
  controller()->SpeakOrEnqueue(std::move(owner));
  platform_impl()->StartSpeaking(true);

  auto foreign = std::make_unique<TtsUtteranceImpl>(&foreign_context, nullptr);
  foreign->SetShouldClearQueue(false);
  const int foreign_id = foreign->GetId();
  controller()->SpeakOrEnqueue(std::move(foreign));
  // The controller has one global pause; normal stopping clears it.
  controller()->Pause();
  ASSERT_TRUE(controller()->IsPausedForTesting());

  const int stops = platform_impl()->stop_speaking_called();
  ReleaseBrowserContext();
  base::RunLoop().RunUntilIdle();

  EXPECT_FALSE(controller()->IsPausedForTesting());
  EXPECT_EQ(stops + 1, platform_impl()->stop_speaking_called());
  ASSERT_TRUE(TtsControllerCurrentUtterance());
  EXPECT_EQ(foreign_id, TtsControllerCurrentUtterance()->GetId());
  EXPECT_TRUE(IsUtteranceListEmpty());
  platform_impl()->StartSpeaking(true);
  platform_impl()->FinishSpeaking();
  EXPECT_FALSE(TtsControllerCurrentUtterance());
}

TEST_F(TtsControllerTest, XrioDeferredDestructionPreservesReplacementAndPause) {
  TestBrowserContext foreign_context;
  auto owner = CreateUtteranceImpl();
  owner->SetShouldClearQueue(false);
  const int owner_id = owner->GetId();
  controller()->SpeakOrEnqueue(std::move(owner));
  platform_impl()->StartSpeaking(true);

  auto foreign = std::make_unique<TtsUtteranceImpl>(&foreign_context, nullptr);
  foreign->SetShouldClearQueue(false);
  const int foreign_id = foreign->GetId();
  auto lifetime = std::make_shared<XrioSpeechDelegateLifetime>();
  foreign->SetEventDelegate(
      std::make_unique<XrioSpeechLifetimeDelegate>(lifetime));
  controller()->SpeakOrEnqueue(std::move(foreign));

  // Keep the object alive: its destructor can itself drain posted tasks.
  controller()->OnBrowserContextDestroyed(browser_context());

  // The native end may arrive before destruction's posted stop runs.
  controller()->OnTtsEvent(owner_id, TTS_EVENT_END, 0, 0, {});
  ASSERT_TRUE(TtsControllerCurrentUtterance());
  ASSERT_EQ(foreign_id, TtsControllerCurrentUtterance()->GetId());
  platform_impl()->StartSpeaking(true);
  controller()->OnTtsEvent(foreign_id, TTS_EVENT_START, 0, 0, {});
  controller()->Pause();
  controller()->OnTtsEvent(foreign_id, TTS_EVENT_PAUSE, 0, 0, {});
  const int stops = platform_impl()->stop_speaking_called();
  base::RunLoop().RunUntilIdle();

  EXPECT_TRUE(controller()->IsPausedForTesting());
  EXPECT_EQ(stops, platform_impl()->stop_speaking_called());
  EXPECT_EQ((std::vector<TtsEventType>{TTS_EVENT_START, TTS_EVENT_PAUSE}),
            lifetime->events);
  ASSERT_TRUE(TtsControllerCurrentUtterance());
  EXPECT_EQ(foreign_id, TtsControllerCurrentUtterance()->GetId());

  // Controls for Chromium's existing rejection of old controller events.
  controller()->OnTtsEvent(owner_id, TTS_EVENT_END, 0, 0, {});
  controller()->OnTtsEvent(owner_id, TTS_EVENT_ERROR, 0, 0, "old owner");
  EXPECT_TRUE(controller()->IsPausedForTesting());
  ASSERT_TRUE(TtsControllerCurrentUtterance());
  EXPECT_EQ(foreign_id, TtsControllerCurrentUtterance()->GetId());
  controller()->Resume();
  controller()->OnTtsEvent(foreign_id, TTS_EVENT_RESUME, 0, 0, {});
  platform_impl()->FinishSpeaking();
  EXPECT_FALSE(TtsControllerCurrentUtterance());
  EXPECT_EQ((std::vector<TtsEventType>{TTS_EVENT_START, TTS_EVENT_PAUSE,
                                       TTS_EVENT_RESUME, TTS_EVENT_END}),
            lifetime->events);
  EXPECT_EQ(1, lifetime->destructions);
}

TEST_F(TtsControllerTest, XrioPendingDestructionDeletesDelegateWithoutEvents) {
  TestBrowserContext foreign_context;
  auto foreign = std::make_unique<TtsUtteranceImpl>(&foreign_context, nullptr);
  foreign->SetShouldClearQueue(false);
  const int foreign_id = foreign->GetId();
  controller()->SpeakOrEnqueue(std::move(foreign));
  platform_impl()->StartSpeaking(true);

  auto lifetime = std::make_shared<XrioSpeechDelegateLifetime>();
  auto owner = CreateUtteranceImpl();
  owner->SetShouldClearQueue(false);
  owner->SetEventDelegate(
      std::make_unique<XrioSpeechLifetimeDelegate>(lifetime));
  controller()->SpeakOrEnqueue(std::move(owner));
  const int stops = platform_impl()->stop_speaking_called();
  ReleaseBrowserContext();

  EXPECT_EQ(1, lifetime->destructions);
  EXPECT_TRUE(lifetime->events.empty());
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(stops, platform_impl()->stop_speaking_called());
  ASSERT_TRUE(TtsControllerCurrentUtterance());
  EXPECT_EQ(foreign_id, TtsControllerCurrentUtterance()->GetId());
  platform_impl()->FinishSpeaking();
  EXPECT_FALSE(TtsControllerCurrentUtterance());
}

#if BUILDFLAG(IS_LINUX)
TEST_F(TtsControllerTest, XrioSpeechConnectionClearedBeforeFree) {
  raw_ptr<SPDConnection> connection = new SPDConnection{};
  SPDConnection* original = connection.get();
  int closes = 0;
  auto close = [&](SPDConnection* closing) {
    EXPECT_EQ(nullptr, connection);
    EXPECT_EQ(original, closing);
    ++closes;
    delete closing;
  };

  xrio::CloseSpeechConnection(connection, close);
  EXPECT_EQ(nullptr, connection);
  EXPECT_EQ(1, closes);
  xrio::CloseSpeechConnection(connection, close);
  EXPECT_EQ(1, closes);
}
#endif

}  // namespace content

// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. Pages speak through their frame's speech
// service, so these tests bind it as a frame does, in two Sessions and in the
// regular profile, with a fake in place of the host's speech service.
#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/files/scoped_temp_dir.h"
#include "base/functional/callback.h"
#include "base/run_loop.h"
#include "content/browser/renderer_host/render_frame_host_impl.h"
#include "content/browser/speech/tts_controller_impl.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/tts_controller.h"
#include "content/public/browser/tts_platform.h"
#include "content/public/browser/tts_utterance.h"
#include "content/public/test/navigation_simulator.h"
#include "content/public/test/test_browser_context.h"
#include "content/test/test_render_view_host.h"
#include "content/test/test_web_contents.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/mojom/speech/speech_synthesis.mojom.h"
#include "url/gurl.h"
#include "xrio/browser/session_context.h"

namespace content {
namespace {

using Events = std::vector<std::string>;

// Stands in for the host's speech service, which Chrome's shared controller
// speaks through: it starts each utterance and keeps it until it is stopped,
// as a service does while it speaks.
class HostSpeechService final : public TtsPlatform {
 public:
  int speaks() const { return speaks_; }
  int pauses() const { return pauses_; }

  bool PlatformImplSupported() override { return true; }
  bool PlatformImplInitialized() override { return true; }
  void LoadBuiltInTtsEngine(BrowserContext*) override {}
  void Speak(int,
             const std::string&,
             const std::string&,
             const VoiceData&,
             const UtteranceContinuousParameters&,
             base::OnceCallback<void(bool)> did_start_speaking) override {
    ++speaks_;
    std::move(did_start_speaking).Run(true);
  }
  bool StopSpeaking() override { return true; }
  bool IsSpeaking() override { return false; }
  void GetVoices(std::vector<VoiceData>*) override {}
  void Pause() override { ++pauses_; }
  void Resume() override {}
  void WillSpeakUtteranceWithVoice(TtsUtterance*, const VoiceData&) override {}
  std::string GetError() override { return {}; }
  void ClearError() override {}
  void SetError(const std::string&) override {}
  void Shutdown() override {}
  void FinalizeVoiceOrdering(std::vector<VoiceData>&) override {}
  void RefreshVoices() override {}

 private:
  int speaks_ = 0;
  int pauses_ = 0;
};

// What a page hears of one utterance, as Blink's client does.
class Utterance final : public blink::mojom::SpeechSynthesisClient {
 public:
  mojo::PendingRemote<blink::mojom::SpeechSynthesisClient> Bind() {
    return receiver_.BindNewPipeAndPassRemote();
  }
  const Events& events() const { return events_; }

  void OnStartedSpeaking() override { events_.push_back("start"); }
  void OnFinishedSpeaking(
      blink::mojom::SpeechSynthesisErrorCode error_code) override {
    switch (error_code) {
      case blink::mojom::SpeechSynthesisErrorCode::kNoError:
        events_.push_back("end");
        break;
      case blink::mojom::SpeechSynthesisErrorCode::kInterrupted:
        events_.push_back("interrupted");
        break;
      case blink::mojom::SpeechSynthesisErrorCode::kCancelled:
        events_.push_back("canceled");
        break;
      case blink::mojom::SpeechSynthesisErrorCode::kErrorOccurred:
        events_.push_back("error");
        break;
    }
  }
  void OnPausedSpeaking() override { events_.push_back("pause"); }
  void OnResumedSpeaking() override { events_.push_back("resume"); }
  void OnEncounteredWordBoundary(uint32_t, uint32_t) override {}
  void OnEncounteredSentenceBoundary(uint32_t, uint32_t) override {}
  // Blink reports this as `synthesis-failed`.
  void OnEncounteredSpeakingError() override { events_.push_back("failed"); }

 private:
  mojo::Receiver<blink::mojom::SpeechSynthesisClient> receiver_{this};
  Events events_;
};

// Counts the voice lists a page is sent: each is a `voiceschanged` event.
class VoiceLists final : public blink::mojom::SpeechSynthesisVoiceListObserver {
 public:
  mojo::PendingRemote<blink::mojom::SpeechSynthesisVoiceListObserver> Bind() {
    return receiver_.BindNewPipeAndPassRemote();
  }
  int count() const { return count_; }

  void OnSetVoiceList(
      std::vector<blink::mojom::SpeechSynthesisVoicePtr>) override {
    ++count_;
  }

 private:
  mojo::Receiver<blink::mojom::SpeechSynthesisVoiceListObserver> receiver_{
      this};
  int count_ = 0;
};

// A page's speech service, bound through its frame as Blink binds it.
class SpeakingPage {
 public:
  explicit SpeakingPage(std::unique_ptr<WebContents> contents)
      : contents_(std::move(contents)) {
    NavigationSimulator::NavigateAndCommitFromBrowser(
        contents_.get(), GURL("https://speech.test/"));
    static_cast<RenderFrameHostImpl*>(contents_->GetPrimaryMainFrame())
        ->GetSpeechSynthesis(speech_.BindNewPipeAndPassReceiver());
  }

  void Speak(Utterance& utterance) {
    auto request = blink::mojom::SpeechSynthesisUtterance::New();
    request->text = "A speech isolation control.";
    request->volume = blink::mojom::kSpeechSynthesisDoublePrefNotSet;
    request->rate = blink::mojom::kSpeechSynthesisDoublePrefNotSet;
    request->pitch = blink::mojom::kSpeechSynthesisDoublePrefNotSet;
    speech_->Speak(std::move(request), utterance.Bind());
    Settle();
  }
  void Pause() {
    speech_->Pause();
    Settle();
  }
  void Resume() {
    speech_->Resume();
    Settle();
  }
  void Cancel() {
    speech_->Cancel();
    Settle();
  }
  void ListVoices(VoiceLists& lists) {
    speech_->AddVoiceListObserver(lists.Bind());
    Settle();
  }

 private:
  // Delivers the command, then every event it caused.
  static void Settle() { base::RunLoop().RunUntilIdle(); }

  std::unique_ptr<WebContents> contents_;
  mojo::Remote<blink::mojom::SpeechSynthesis> speech_;
};

class SessionSpeechTest : public RenderViewHostImplTestHarness {
 protected:
  void SetUp() override {
    RenderViewHostImplTestHarness::SetUp();
    ASSERT_TRUE(user_data_directory_.CreateUniqueTempDir());
    TtsControllerImpl::GetInstance()->SetTtsPlatform(&host_);
  }

  void TearDown() override {
    // Chrome's controller is the process's: leave it idle and unpaused, on
    // the platform it would find for itself.
    auto* shared = TtsControllerImpl::GetInstance();
    shared->Stop();
    base::RunLoop().RunUntilIdle();
    shared->SetTtsPlatform(nullptr);
    RenderViewHostImplTestHarness::TearDown();
  }

  // An off-the-record BrowserContext marked as a Session's before any of its
  // frames exists, as Chrome marks one.
  std::unique_ptr<TestBrowserContext> MakeSession() {
    auto context = std::make_unique<TestBrowserContext>();
    context->set_is_off_the_record(true);
    xrio::MarkSessionContext(*context, user_data_directory_.GetPath());
    return context;
  }

  static std::unique_ptr<SpeakingPage> OpenPage(BrowserContext& context) {
    return std::make_unique<SpeakingPage>(
        TestWebContents::Create(&context, SiteInstance::Create(&context)));
  }

  std::unique_ptr<SpeakingPage> OpenRegularPage() {
    return OpenPage(*browser_context());
  }

  const HostSpeechService& host() const { return host_; }

 private:
  base::ScopedTempDir user_data_directory_;
  HostSpeechService host_;
};

// What a page hears of an utterance without a speech service, as in the
// Engine's launch.
Events Failed() {
  return {"failed"};
}

TEST_F(SessionSpeechTest, SessionsNeverSpeakThroughTheHostsService) {
  auto session = MakeSession();
  auto page = OpenPage(*session);
  Utterance utterance;
  page->Speak(utterance);
  EXPECT_EQ(utterance.events(), Failed());
  EXPECT_EQ(host().speaks(), 0);

  // The regular profile still speaks through the host's service.
  auto regular = OpenRegularPage();
  Utterance spoken;
  regular->Speak(spoken);
  EXPECT_EQ(host().speaks(), 1);
  regular->Cancel();
  EXPECT_EQ(spoken.events(), Events{"interrupted"});
}

TEST_F(SessionSpeechTest, OneSessionsPauseHoldsNoOtherSession) {
  auto a = MakeSession();
  auto b = MakeSession();
  auto page_a = OpenPage(*a);
  auto page_b = OpenPage(*b);
  page_a->Pause();

  Utterance in_b;
  page_b->Speak(in_b);
  EXPECT_EQ(in_b.events(), Failed());

  // The pause still holds its own Session's speech until it resumes.
  Utterance in_a;
  page_a->Speak(in_a);
  EXPECT_TRUE(in_a.events().empty());
  page_a->Resume();
  EXPECT_EQ(in_a.events(), Failed());
}

TEST_F(SessionSpeechTest, OneSessionsCancelLeavesAnothersHeldSpeech) {
  auto a = MakeSession();
  auto b = MakeSession();
  auto page_a = OpenPage(*a);
  auto page_b = OpenPage(*b);
  page_b->Pause();
  Utterance held;
  page_b->Speak(held);
  ASSERT_TRUE(held.events().empty());

  page_a->Cancel();
  EXPECT_TRUE(held.events().empty());
  page_b->Resume();
  EXPECT_EQ(held.events(), Failed());
}

TEST_F(SessionSpeechTest, OneSessionsResumeLeavesAnotherPaused) {
  auto a = MakeSession();
  auto b = MakeSession();
  auto page_a = OpenPage(*a);
  auto page_b = OpenPage(*b);
  page_b->Pause();
  Utterance held;
  page_b->Speak(held);

  // Blink sends a resume only from a page with an utterance of its own.
  page_a->Pause();
  Utterance in_a;
  page_a->Speak(in_a);
  page_a->Resume();
  EXPECT_EQ(in_a.events(), Failed());
  EXPECT_TRUE(held.events().empty());

  page_b->Resume();
  EXPECT_EQ(held.events(), Failed());
}

TEST_F(SessionSpeechTest, TheRegularProfilesPausedSpeechHoldsNoSession) {
  auto regular = OpenRegularPage();
  Utterance paused;
  regular->Speak(paused);
  regular->Pause();
  ASSERT_EQ(host().speaks(), 1);
  ASSERT_EQ(host().pauses(), 1);

  auto session = MakeSession();
  auto page = OpenPage(*session);
  Utterance in_session;
  page->Speak(in_session);
  EXPECT_EQ(in_session.events(), Failed());

  // Nor does the Session's speech reach the regular profile's.
  page->Cancel();
  EXPECT_TRUE(paused.events().empty());
  EXPECT_EQ(host().speaks(), 1);
}

TEST_F(SessionSpeechTest, EndingASessionLeavesAnothersHeldSpeech) {
  auto a = MakeSession();
  auto b = MakeSession();
  auto page_a = OpenPage(*a);
  auto page_b = OpenPage(*b);
  page_a->Pause();
  Utterance ended;
  page_a->Speak(ended);
  page_b->Pause();
  Utterance held;
  page_b->Speak(held);

  // The Session's controller ends with its BrowserContext, holding speech.
  page_a.reset();
  a.reset();
  base::RunLoop().RunUntilIdle();
  EXPECT_TRUE(ended.events().empty());
  EXPECT_TRUE(held.events().empty());

  page_b->Resume();
  EXPECT_EQ(held.events(), Failed());
}

TEST_F(SessionSpeechTest, HostVoiceChangesReachNoSession) {
  auto session = MakeSession();
  auto page = OpenPage(*session);
  auto regular = OpenRegularPage();
  VoiceLists session_lists;
  VoiceLists regular_lists;
  page->ListVoices(session_lists);
  regular->ListVoices(regular_lists);
  ASSERT_EQ(session_lists.count(), 1);
  ASSERT_EQ(regular_lists.count(), 1);

  // As when the host's service finishes loading its voices.
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(regular_lists.count(), 2);
  EXPECT_EQ(session_lists.count(), 1);
}

TEST_F(SessionSpeechTest, PagesOfOneSessionShareItsSpeech) {
  auto session = MakeSession();
  auto first = OpenPage(*session);
  auto second = OpenPage(*session);
  first->Pause();
  Utterance held;
  second->Speak(held);
  EXPECT_TRUE(held.events().empty());

  first->Resume();
  EXPECT_EQ(held.events(), Failed());
}

}  // namespace
}  // namespace content

// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. Pages speak through their frame's speech
// service, so these tests bind it as a frame does, in two Sessions and in the
// regular profile, with a fake in place of the host's speech service.
#include <cstdint>
#include <memory>
#include <optional>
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
#include "net/base/network_change_notifier.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/mojom/speech/speech_synthesis.mojom.h"
#include "url/gurl.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/session_voices.h"
#include "xrio/common/persona.h"

namespace content {
namespace {

using Events = std::vector<std::string>;

// Stands in for the host's speech service, which Chrome's shared controller
// speaks through: it starts each utterance and keeps it until it is stopped,
// as a service does while it speaks, and lists the voices it is given.
class HostSpeechService final : public TtsPlatform {
 public:
  int speaks() const { return speaks_; }
  int pauses() const { return pauses_; }
  // Whether it has read its voices, as Windows' reads them on a thread of
  // its own after it starts.
  void set_initialized(bool initialized) { initialized_ = initialized; }
  void set_voices(std::vector<std::string> names) {
    voices_.clear();
    for (auto& name : names) {
      VoiceData voice;
      voice.name = std::move(name);
      voice.lang = "en-US";
      voice.native = true;
      voices_.push_back(std::move(voice));
    }
  }

  bool PlatformImplSupported() override { return true; }
  bool PlatformImplInitialized() override { return initialized_; }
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
  void GetVoices(std::vector<VoiceData>* voices) override {
    voices->insert(voices->end(), voices_.begin(), voices_.end());
  }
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
  bool initialized_ = true;
  std::vector<VoiceData> voices_;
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
// Keeps the names of the last list's local voices.
class VoiceLists final : public blink::mojom::SpeechSynthesisVoiceListObserver {
 public:
  mojo::PendingRemote<blink::mojom::SpeechSynthesisVoiceListObserver> Bind() {
    return receiver_.BindNewPipeAndPassRemote();
  }
  int count() const { return count_; }
  const std::vector<std::string>& local() const { return local_; }

  void OnSetVoiceList(
      std::vector<blink::mojom::SpeechSynthesisVoicePtr> voices) override {
    ++count_;
    local_.clear();
    for (const auto& voice : voices) {
      if (voice->is_local_service) {
        local_.push_back(voice->name);
      }
    }
  }

 private:
  mojo::Receiver<blink::mojom::SpeechSynthesisVoiceListObserver> receiver_{
      this};
  int count_ = 0;
  std::vector<std::string> local_;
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
    // A Session without a Persona lists the host's voices, as on a build that
    // applies no Persona, on every system: these Sessions have none.
    machine_.emplace(&host_);
  }

  void TearDown() override {
    // Chrome's controller is the process's: leave it idle and unpaused, on
    // the platform it would find for itself.
    auto* shared = TtsControllerImpl::GetInstance();
    // Online again, for the cases after this one: the shared controller hears
    // the connection for the whole test process.
    net::NetworkChangeNotifier::NotifyObserversOfNetworkChangeForTests(
        net::NetworkChangeNotifier::CONNECTION_UNKNOWN);
    shared->Stop();
    base::RunLoop().RunUntilIdle();
    shared->SetTtsPlatform(nullptr);
    RenderViewHostImplTestHarness::TearDown();
    machine_.reset();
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

  // A Session with a Persona, marked and given its settings as Chrome does.
  std::unique_ptr<TestBrowserContext> MakePersonaSession() {
    auto context = MakeSession();
    xrio::SessionSettings::Attach(
        *context, std::make_unique<xrio::SessionSettings>(
                      xrio::AdmittedPersona{xrio::Persona(),
                                            xrio::SessionWindowGeometry()},
                      std::nullopt, std::nullopt));
    return context;
  }

  std::unique_ptr<SpeakingPage> OpenRegularPage() {
    return OpenPage(*browser_context());
  }

  HostSpeechService& host() { return host_; }

  // As the host's notifier tells every controller the host is offline,
  // which drops their network voices.
  static void GoOffline() {
    net::NetworkChangeNotifier::NotifyObserversOfNetworkChangeForTests(
        net::NetworkChangeNotifier::CONNECTION_NONE);
    base::RunLoop().RunUntilIdle();
  }

 private:
  base::ScopedTempDir user_data_directory_;
  HostSpeechService host_;
  std::optional<xrio::ScopedMachineSpeechForTesting> machine_;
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

// An event of the host's that changes none of its voices, as an extension
// engine's in another BrowserContext, reaches no Session.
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

  // A change the shared controller hears that leaves the machine's voices as
  // they were: the host's service lists none here before or after it.
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(regular_lists.count(), 2);
  EXPECT_EQ(session_lists.count(), 1);
}

// A Session that presents the machine lists the machine's voices, and hears
// each change of them, as Chrome's pages on the machine do, while it still
// speaks through no service (SessionsNeverSpeakThroughTheHostsService).
TEST_F(SessionSpeechTest, ASessionPresentingTheMachineListsItsVoices) {
  host().set_voices({"Microsoft David"});
  auto a = MakeSession();
  auto page_a = OpenPage(*a);
  VoiceLists lists_a;
  page_a->ListVoices(lists_a);
  ASSERT_EQ(lists_a.count(), 1);
  EXPECT_EQ(lists_a.local(), std::vector<std::string>{"Microsoft David"});

  // Another Session lists the same, after the first asked.
  auto b = MakeSession();
  auto page_b = OpenPage(*b);
  VoiceLists lists_b;
  page_b->ListVoices(lists_b);
  EXPECT_EQ(lists_b.local(), lists_a.local());

  // As when the machine's platform has read a voice more.
  host().set_voices({"Microsoft David", "Microsoft Zira"});
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists_a.count(), 2);
  EXPECT_EQ(lists_b.count(), 2);
  EXPECT_EQ(lists_a.local(),
            (std::vector<std::string>{"Microsoft David", "Microsoft Zira"}));

  // An event that changes none of them reaches neither.
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists_a.count(), 2);
  EXPECT_EQ(lists_b.count(), 2);
}

// While the machine's platform is still reading its voices, a Session's page
// is given no first list, as Chrome's page is given none while its platform
// reads them: offline, that list would be empty, and the page would read it
// as the answer. It is given the machine's voices once they are read.
TEST_F(SessionSpeechTest, ASessionsFirstListWaitsForTheMachinesVoices) {
  host().set_initialized(false);
  auto session = MakeSession();
  auto page = OpenPage(*session);
  GoOffline();
  VoiceLists lists;
  page->ListVoices(lists);
  EXPECT_EQ(lists.count(), 0);

  // As when Windows' platform has read the machine's voices.
  host().set_voices({"Microsoft David"});
  host().set_initialized(true);
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists.count(), 1);
  EXPECT_EQ(lists.local(), std::vector<std::string>{"Microsoft David"});
}

// A machine that reads no voice at all still gives a page held back from an
// empty first list that list once it has read them, as Chrome does once its
// platform has: the page is told the reading has ended.
TEST_F(SessionSpeechTest, ASessionsFirstListComesWhenTheMachineReadsNoVoice) {
  host().set_initialized(false);
  auto session = MakeSession();
  auto page = OpenPage(*session);
  GoOffline();
  VoiceLists lists;
  page->ListVoices(lists);
  EXPECT_EQ(lists.count(), 0);

  // As when Windows' platform has read the machine's voices, and found none.
  host().set_initialized(true);
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists.count(), 1);
  EXPECT_TRUE(lists.local().empty());
}

// A Session that ends stops hearing the machine's voices, and another still
// hears each change of them.
TEST_F(SessionSpeechTest, EndingASessionLeavesAnotherHearingTheMachinesVoices) {
  host().set_voices({"Microsoft David"});
  auto a = MakeSession();
  auto b = MakeSession();
  auto page_a = OpenPage(*a);
  auto page_b = OpenPage(*b);
  VoiceLists lists_a;
  VoiceLists lists_b;
  page_a->ListVoices(lists_a);
  page_b->ListVoices(lists_b);
  ASSERT_EQ(lists_b.count(), 1);

  page_a.reset();
  a.reset();
  base::RunLoop().RunUntilIdle();
  host().set_voices({"Microsoft David", "Microsoft Zira"});
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists_b.count(), 2);
  EXPECT_EQ(lists_b.local(),
            (std::vector<std::string>{"Microsoft David", "Microsoft Zira"}));
}

// A Session that presents a Persona lists its Persona's voices, and no change
// of the machine's reaches it.
TEST_F(SessionSpeechTest, APersonaSessionHearsNoChangeOfTheMachinesVoices) {
  host().set_voices({"Microsoft David"});
  auto session = MakePersonaSession();
  auto page = OpenPage(*session);
  VoiceLists lists;
  page->ListVoices(lists);
  ASSERT_EQ(lists.count(), 1);
  EXPECT_TRUE(lists.local().empty());

  host().set_voices({"Microsoft David", "Microsoft Zira"});
  TtsControllerImpl::GetInstance()->VoicesChanged();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(lists.count(), 1);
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

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_speech.h"

#include <string>
#include <utility>
#include <vector>

#include "base/functional/callback.h"
#include "base/supports_user_data.h"
#include "content/browser/speech/tts_controller_impl.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/tts_controller.h"
#include "content/public/browser/tts_platform.h"
#include "content/public/browser/tts_utterance.h"
#include "xrio/browser/session_context.h"

namespace xrio {
namespace {

// A platform without a speech service, as Chrome's Linux platform is when the
// browser is not given one: it lists no voice and speaks nothing, so the
// controller fails each utterance at once. It holds no state, so every
// Session's controller can share it.
class NoSpeechService final : public content::TtsPlatform {
 public:
  bool PlatformImplSupported() override { return false; }
  bool PlatformImplInitialized() override { return false; }
  void LoadBuiltInTtsEngine(content::BrowserContext*) override {}
  void Speak(int,
             const std::string&,
             const std::string&,
             const content::VoiceData&,
             const content::UtteranceContinuousParameters&,
             base::OnceCallback<void(bool)> did_start_speaking) override {
    std::move(did_start_speaking).Run(false);
  }
  bool StopSpeaking() override { return true; }
  bool IsSpeaking() override { return false; }
  void GetVoices(std::vector<content::VoiceData>*) override {}
  void Pause() override {}
  void Resume() override {}
  void WillSpeakUtteranceWithVoice(content::TtsUtterance*,
                                   const content::VoiceData&) override {}
  std::string GetError() override { return {}; }
  void ClearError() override {}
  void SetError(const std::string&) override {}
  void Shutdown() override {}
  void FinalizeVoiceOrdering(std::vector<content::VoiceData>&) override {}
  void RefreshVoices() override {}
};

// Chrome's controller, owned by one Session's BrowserContext.
class SessionSpeechController final : public content::TtsControllerImpl,
                                      public base::SupportsUserData::Data {
 public:
  SessionSpeechController() {
    // The controller's only way to take a platform other than the host's.
    static NoSpeechService no_speech_service;
    SetTtsPlatform(&no_speech_service);
  }
  ~SessionSpeechController() override = default;
};

constexpr char kSpeechControllerKey[] = "xrio::SessionSpeechController";

}  // namespace

content::TtsControllerImpl& SpeechController(content::BrowserContext& context) {
  if (!IsSessionContext(context)) {
    return *content::TtsControllerImpl::GetInstance();
  }
  auto* controller = static_cast<SessionSpeechController*>(
      context.GetUserData(kSpeechControllerKey));
  if (!controller) {
    auto created = std::make_unique<SessionSpeechController>();
    controller = created.get();
    context.SetUserData(kSpeechControllerKey, std::move(created));
  }
  return *controller;
}

std::optional<int> DiscardDestroyedContextSpeech(
    content::BrowserContext* browser_context,
    content::TtsUtterance* current_utterance,
    std::list<std::unique_ptr<content::TtsUtterance>>& pending_utterances) {
  for (auto it = pending_utterances.begin(); it != pending_utterances.end();) {
    if ((*it)->GetBrowserContext() != browser_context) {
      ++it;
      continue;
    }
    (*it)->ClearBrowserContext();
    (*it)->Finish();
    it = pending_utterances.erase(it);
  }
  if (!current_utterance ||
      current_utterance->GetBrowserContext() != browser_context) {
    return std::nullopt;
  }
  current_utterance->ClearBrowserContext();
  return current_utterance->GetId();
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_speech.h"

#include <optional>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/supports_user_data.h"
#include "content/browser/speech/tts_controller_impl.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/tts_controller.h"
#include "content/public/browser/tts_platform.h"
#include "content/public/browser/tts_utterance.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_voices.h"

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

// What a page could tell apart of a list of voices.
using VoiceKeys = std::vector<
    std::tuple<std::string, std::string, std::string, bool, bool, std::string>>;

// The machine's voices as `machine` lists them now, or nothing until it has
// read them: a machine that has read none differs from one still reading, so
// that a page held back from an empty first list is given it once they are
// read.
std::optional<VoiceKeys> MachineVoiceKeys(content::TtsPlatform& machine) {
  if (!machine.PlatformImplSupported() || !machine.PlatformImplInitialized()) {
    return std::nullopt;
  }
  std::vector<content::VoiceData> voices;
  machine.GetVoices(&voices);
  VoiceKeys keys;
  for (const auto& voice : voices) {
    keys.emplace_back(voice.name, voice.lang, voice.engine_id, voice.remote,
                      voice.native, voice.native_voice_identifier);
  }
  return keys;
}

// Chrome's controller, owned by one Session's BrowserContext.
//
// A Session that presents the machine lists the machine's voices
// (session_voices.h), whose platform tells only Chrome's shared controller
// when they change, as when it has read them. Such a Session's controller
// hears the shared controller's changes and passes on to its own pages each
// that changed the machine's voices, and no other: the shared controller also
// hears of the extension engines of every other BrowserContext.
class SessionSpeechController final : public content::TtsControllerImpl,
                                      public base::SupportsUserData::Data,
                                      public content::VoicesChangedDelegate {
 public:
  explicit SessionSpeechController(content::TtsPlatform* machine)
      : machine_(machine) {
    // The controller's only way to take a platform other than the host's.
    static NoSpeechService no_speech_service;
    SetTtsPlatform(&no_speech_service);
    if (machine_) {
      machine_voices_ = MachineVoiceKeys(*machine_);
      content::TtsControllerImpl::GetInstance()->AddVoicesChangedDelegate(this);
    }
  }
  ~SessionSpeechController() override {
    if (machine_) {
      content::TtsControllerImpl::GetInstance()->RemoveVoicesChangedDelegate(
          this);
    }
  }

  // content::VoicesChangedDelegate:
  void OnVoicesChanged() override {
    std::optional<VoiceKeys> now = MachineVoiceKeys(*machine_);
    if (now == machine_voices_) {
      return;
    }
    machine_voices_ = std::move(now);
    VoicesChanged();
  }

 private:
  // The machine's platform, for a Session that presents the machine.
  const raw_ptr<content::TtsPlatform> machine_;
  // The machine's voices as this Session's pages were last told them, or
  // nothing while the machine was still reading them.
  std::optional<VoiceKeys> machine_voices_;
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
    auto created = std::make_unique<SessionSpeechController>(
        MachineSpeechPlatform(context));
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

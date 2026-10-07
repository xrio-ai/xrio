// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_speech.h"

#include "content/public/browser/tts_utterance.h"

namespace xrio {

std::optional<int> DiscardDestroyedSessionSpeech(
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

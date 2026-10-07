// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SPEECH_H_
#define XRIO_BROWSER_SESSION_SPEECH_H_

#include <list>
#include <memory>
#include <optional>

namespace content {
class BrowserContext;
class TtsUtterance;
}  // namespace content

namespace xrio {

// Removes only the destroyed Session's queued speech without notifying its
// renderers. Clears an owned active utterance's context pointer and returns its
// identity for deferred stopping, avoiding a dangling context during cleanup.
std::optional<int> DiscardDestroyedSessionSpeech(
    content::BrowserContext* browser_context,
    content::TtsUtterance* current_utterance,
    std::list<std::unique_ptr<content::TtsUtterance>>& pending_utterances);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SPEECH_H_

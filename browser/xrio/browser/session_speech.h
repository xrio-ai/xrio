// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SPEECH_H_
#define XRIO_BROWSER_SESSION_SPEECH_H_

#include <list>
#include <memory>
#include <optional>

namespace content {
class BrowserContext;
class TtsControllerImpl;
class TtsUtterance;
}  // namespace content

namespace xrio {

// The speech controller that the pages of `context` speak through. A
// Session's is Chrome's controller made for that Session alone, when its first
// page uses speech, and ended with its BrowserContext: its queue, its pause and
// its utterances belong to the Session, whose pages share them as the pages of
// one browser do, and no other Session's commands or events reach them. It has
// no speech service, since the host's is shared by every program on the
// machine and one client's speech can interrupt another's there, so each of a
// Session's utterances fails as in Chrome without a service, which is how the
// Engine launches the browser. A Session that presents the machine still
// lists the machine's voices (session_voices.h), and its controller passes on
// to its pages each change of them. Any other BrowserContext speaks through
// Chrome's shared controller.
content::TtsControllerImpl& SpeechController(content::BrowserContext& context);

// Removes only the destroyed BrowserContext's queued speech from Chrome's
// shared controller, without notifying its renderers. Clears an owned active
// utterance's context pointer and returns its identity for deferred stopping,
// avoiding a dangling context during cleanup.
std::optional<int> DiscardDestroyedContextSpeech(
    content::BrowserContext* browser_context,
    content::TtsUtterance* current_utterance,
    std::list<std::unique_ptr<content::TtsUtterance>>& pending_utterances);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SPEECH_H_

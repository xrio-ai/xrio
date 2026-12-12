// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_VOICES_H_
#define XRIO_BROWSER_SESSION_VOICES_H_

#include <vector>

#include "base/memory/raw_ptr.h"
#include "content/common/content_export.h"

namespace content {
class BrowserContext;
class TtsPlatform;
struct VoiceData;
}  // namespace content

namespace xrio {

// Lists a Session's voices in place of the host's: its Persona's own, local,
// in the order the device lists them, then Google Chrome's network voices,
// which Chrome lists only while the host is online and `allow_remote_voices`
// holds. A Session that presents the machine, on a build that applies no
// Persona, lists the machine's own voices in their place
// (MachineSpeechPlatform). Returns false, and lists nothing, for any other
// context: one that is not a Session's, and a Session without a Persona on a
// build that applies Personas, which lists what its controller does.
bool ListSessionVoices(const content::BrowserContext* context,
                       bool allow_remote_voices,
                       std::vector<content::VoiceData>& voices);

// The machine's speech platform, whose voices a Session that presents the
// machine lists, as Chrome on that machine does, though the Session still
// speaks through none (session_speech.h): Chrome's own platform, on a build
// that applies no Persona, for a Session without one. Null for any other
// context, and on a build that applies Personas, where a Session without one
// lists none, as Chrome on Linux does without a speech service.
content::TtsPlatform* MachineSpeechPlatform(
    const content::BrowserContext& context);

// Whether the machine's platform is still reading its voices, for a Session
// that presents the machine (MachineSpeechPlatform). A page whose first list
// would then be empty, as offline, is given none until they are read, as
// Chrome's page is while its own platform reads them
// (SpeechSynthesisImpl::AddVoiceListObserver); one with network voices to
// list is given those at once, and the machine's once they are read.
bool MachineSpeechLoading(const content::BrowserContext& context);

// Starts the machine's speech platform as the browser starts, before any
// Session exists, on a build that applies no Persona. Chrome starts it when
// it is first asked for voices, and Windows' reads them on a thread of its
// own, so a Session's first list would otherwise tell it whether another
// Session had asked first; started here, what a Session sees depends only on
// the time since the browser started. Chrome's shared controller takes the
// platform it would take on first use, so that it still shuts it down.
CONTENT_EXPORT void StartMachineSpeech();

// Makes `platform` the machine's speech platform on any build, while it
// lives, so that the tests run the listing on every system with a platform of
// their own.
class CONTENT_EXPORT ScopedMachineSpeechForTesting {
 public:
  explicit ScopedMachineSpeechForTesting(content::TtsPlatform* platform);
  ScopedMachineSpeechForTesting(const ScopedMachineSpeechForTesting&) = delete;
  ScopedMachineSpeechForTesting& operator=(
      const ScopedMachineSpeechForTesting&) = delete;
  ~ScopedMachineSpeechForTesting();

 private:
  const raw_ptr<content::TtsPlatform> previous_;
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_VOICES_H_

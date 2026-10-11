// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_VOICES_H_
#define XRIO_BROWSER_SESSION_VOICES_H_

#include <vector>

namespace content {
class BrowserContext;
struct VoiceData;
}  // namespace content

namespace xrio {

// Lists a Session's voices in place of the host's: its Persona's own, local,
// in the order the device lists them, then Google Chrome's network voices,
// which Chrome lists only while the host is online and `allow_remote_voices`
// holds. Returns false, and lists nothing, for a context without Session
// settings.
bool ListSessionVoices(const content::BrowserContext* context,
                       bool allow_remote_voices,
                       std::vector<content::VoiceData>& voices);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_VOICES_H_

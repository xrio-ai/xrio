// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_MEDIA_H_
#define XRIO_BROWSER_SESSION_MEDIA_H_

#include <memory>
#include <optional>

#include "xrio/common/session_media.h"

namespace media {
class VideoDecodePerfHistory;
}

namespace xrio {

struct Persona;

// What Chrome's GPU process reports on Windows for the Persona's GPU and
// Windows release: each D3D11 decoder from the GPU vendor's smallest frame,
// each Media Foundation encoder with its transposed copy, and xHE-AAC from
// Windows 11 22H2. Null for other operating systems, whose own codecs Xrio
// does not present yet.
std::optional<SessionMedia> SessionMediaFor(const Persona& persona);

// A Session's decode history, which Media Capabilities answers from. It
// starts empty and stays in memory; Chrome would seed an off-the-record
// profile's from the regular profile's.
std::unique_ptr<media::VideoDecodePerfHistory> CreateSessionDecodeHistory();

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_MEDIA_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SPEECH_CONNECTION_H_
#define XRIO_BROWSER_SPEECH_CONNECTION_H_

#include "base/memory/raw_ptr.h"
#include "third_party/speech-dispatcher/libspeechd.h"

namespace xrio {

// Closing the library connection frees it, so release its checked reference
// before the close operation. The caller runs on the speech worker sequence.
template <typename Close>
void CloseSpeechConnection(raw_ptr<SPDConnection>& connection, Close close) {
  if (!connection)
    return;
  SPDConnection* closing = connection.get();
  connection = nullptr;
  close(closing);
}

}  // namespace xrio

#endif  // XRIO_BROWSER_SPEECH_CONNECTION_H_

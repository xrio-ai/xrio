// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SPEECH_CONNECTION_H_
#define XRIO_BROWSER_SPEECH_CONNECTION_H_

#include "base/compiler_specific.h"
#include "base/memory/raw_ptr.h"
#include "third_party/speech-dispatcher/src/libspeechd.h"

namespace xrio {

// Closing the library connection frees it, so release its checked reference
// before the close operation. The caller runs on the speech worker sequence.
//
// `close` is the speech library's own close, resolved at run time by its
// loader, so control-flow integrity's check of the call can never pass: no
// function of that library is in this binary's tables, so in a build with the
// check the call would stop the browser. Chromium exempts the calls through
// that loader in the speech worker's own file; this call is made here, so it
// is exempted here.
template <typename Close>
NO_SANITIZE("cfi-icall")
void CloseSpeechConnection(raw_ptr<SPDConnection>& connection, Close close) {
  if (!connection)
    return;
  SPDConnection* closing = connection.get();
  connection = nullptr;
  close(closing);
}

}  // namespace xrio

#endif  // XRIO_BROWSER_SPEECH_CONNECTION_H_

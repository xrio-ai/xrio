// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MATH_CHOICE_H_
#define XRIO_COMMON_SESSION_MATH_CHOICE_H_

#include "build/build_config.h"
#include "xrio/common/session_math.h"
#include "xrio/common/session_platform.h"

namespace xrio {

// A renderer of a Session that presents Windows selects Xrio's Windows math
// table, the ports of the functions Chrome on Windows computes with, so the
// calls routed through that table give a page Windows' results. On Windows
// the system's library gives them already, and a Session there presents the
// machine. Called at the renderer's start, before any page code runs.
inline void ChooseSessionMathLibrary() {
#if !BUILDFLAG(IS_WIN)
  if (IsWindowsSessionRenderer()) {
    SetSessionMathLibrary(SessionMathLibrary::kWindows);
  }
#endif
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_CHOICE_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MATH_CHOICE_H_
#define XRIO_COMMON_SESSION_MATH_CHOICE_H_

#include "build/build_config.h"
#include "xrio/common/session_math.h"
#include "xrio/common/session_platform.h"

namespace xrio {

// A renderer of a Session that presents Windows computes what a page can read
// exactly with Chrome on Windows' math library. On Windows the system's is
// that library already, and a Session there presents the machine. Called at
// the renderer's start, before any page code runs.
inline void ChooseSessionMathLibrary() {
#if !BUILDFLAG(IS_WIN)
  if (IsWindowsSessionRenderer()) {
    SetSessionMathLibrary(SessionMathLibrary::kWindows);
  }
#endif
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_CHOICE_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_SESSION_LOCAL_FONTS_H_
#define XRIO_RENDERER_SESSION_LOCAL_FONTS_H_

#include <optional>
#include <string_view>

#include "base/functional/function_ref.h"
#include "mojo/public/cpp/bindings/generic_pending_receiver.h"
#include "third_party/skia/include/core/SkRefCnt.h"

class SkTypeface;

namespace xrio {

// In a Session's renderer, the face local() names, found through the
// Session's font data service, which gives a variable font's position on its
// axes, so that `local("Georgia Bold")` draws its stand-in at the bold face's
// weight; the older font service, which local() uses on Linux, cannot carry
// the position. Null when the Session has no face by the name, and nothing
// outside a Session's renderer. `bind` binds the service's receiver, as the
// renderer's interface broker does.
std::optional<sk_sp<SkTypeface>> MatchSessionLocalFace(
    std::string_view unique_name,
    base::FunctionRef<void(mojo::GenericPendingReceiver)> bind);

}  // namespace xrio

#endif  // XRIO_RENDERER_SESSION_LOCAL_FONTS_H_

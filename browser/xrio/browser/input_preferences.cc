// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/input_preferences.h"

#include "third_party/blink/public/common/web_preferences/web_preferences.h"

namespace xrio {

void ApplyHeadlessDesktopInput(blink::web_pref::WebPreferences& preferences) {
  using blink::mojom::HoverType;
  using blink::mojom::PointerType;

  // A server's missing physical mouse does not remove the headless desktop's
  // mouse input. Preserve touch devices and explicitly configured pointers.
  if (preferences.pointer_events_max_touch_points != 0 ||
      preferences.primary_pointer_type != PointerType::kPointerNone ||
      preferences.available_pointer_types !=
          static_cast<int>(PointerType::kPointerNone)) {
    return;
  }

  preferences.primary_pointer_type = PointerType::kPointerFineType;
  preferences.available_pointer_types =
      static_cast<int>(PointerType::kPointerFineType);
  preferences.primary_hover_type = HoverType::kHoverHoverType;
  preferences.available_hover_types =
      static_cast<int>(HoverType::kHoverHoverType);
}

}  // namespace xrio

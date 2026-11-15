// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_WINDOW_GEOMETRY_H_
#define XRIO_BROWSER_WINDOW_GEOMETRY_H_

#include <string_view>

#include "base/types/expected.h"
#include "ui/gfx/geometry/rect.h"
#include "xrio/common/persona.h"

namespace xrio {

// A browser window as its pages read it, in DIPs.
struct WindowGeometry {
  // Where the window is and how large: screenX, screenY, outerWidth and
  // outerHeight.
  gfx::Rect bounds;
  // Where the page is on the screen, below the browser's toolbars, and the
  // size the browser gives it. Native code derives device pixels, innerWidth
  // and the visual viewport from the size, and input events' screen positions
  // from the origin.
  gfx::Rect page;

  friend bool operator==(const WindowGeometry&,
                         const WindowGeometry&) = default;
};

// A Session's window as its Persona places it, and in fullscreen.
struct SessionWindowGeometry {
  WindowGeometry windowed;
  WindowGeometry fullscreen;
};

// Lays out the Persona's window as Chrome on its operating system reports it,
// or returns the field and the reason it cannot be presented exactly. Expects
// a display that admission accepted: default text size, and a work area
// inside the screen; and, for a Linux Persona, its desktop, with the
// compositor's work area inside the screen and under Wayland only.
base::expected<SessionWindowGeometry, std::string_view> ComputeSessionWindow(
    const Persona& persona);

}  // namespace xrio

#endif  // XRIO_BROWSER_WINDOW_GEOMETRY_H_

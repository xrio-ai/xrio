// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_
#define XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_

#include "ui/color/color_provider_utils.h"

namespace xrio {

// Writes into the light color scheme's map, which the browser sends a page,
// the CSS system colors Chrome on Windows derives from Windows' default
// system colors. Chrome on Windows gives a dark scheme Chromium's own colors,
// which the dark map already holds.
void ApplyWindowsSystemColors(ui::RendererColorMap& light_colors);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_
#define XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_

#include "ui/color/color_provider_utils.h"

namespace blink {
struct RendererPreferences;
}

namespace xrio {

struct PersonaLinuxDesktopSelection;

// Writes into the light color scheme's map, which the browser sends a page,
// the CSS system colors Chrome on Windows derives from Windows' default
// system colors. Chrome on Windows gives a dark scheme Chromium's own colors,
// which the dark map already holds.
void ApplyWindowsSystemColors(ui::RendererColorMap& light_colors);

// Gives a page the colors a Linux desktop's theme selects items in, which
// Chrome on Linux takes from GTK or Qt: pages read them as SelectedItem and
// SelectedItemText in a light scheme, and an OffscreenCanvas's Highlight is
// the background made translucent over white and its HighlightText the
// foreground. An HTML canvas's Highlight, the CSS Highlight keyword and a
// dark scheme keep Chromium's, as Chrome on Linux does.
void ApplyLinuxSelectionColors(const PersonaLinuxDesktopSelection& selection,
                               blink::RendererPreferences& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SYSTEM_COLORS_H_

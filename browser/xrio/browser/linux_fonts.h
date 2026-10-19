// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_LINUX_FONTS_H_
#define XRIO_BROWSER_LINUX_FONTS_H_

#include <string_view>
#include <vector>

#include "base/containers/span.h"
#include "content/common/content_export.h"
#include "ui/gfx/font_render_params.h"
#include "xrio/browser/font_preferences.h"

namespace xrio {

// Whether a Session can present a Linux font set: the browser bundles it
// (linux_font_set.h), and Chrome on its distribution's desktop measured it.
CONTENT_EXPORT bool IsPresentedLinuxFontSet(std::string_view font_set);

// The names of the font sets a Session can present, which
// PresentedLinuxFontSetTest checks each of.
CONTENT_EXPORT std::vector<std::string_view> PresentedLinuxFontSets();

// How a font set's desktop draws text: GNOME's settings on Ubuntu and Debian,
// and Cinnamon's on Mint, which the set's fontconfig rules agree with.
CONTENT_EXPORT gfx::FontRenderParams LinuxDesktopTextSettings(
    std::string_view font_set);

// How Chrome on a font set's desktop draws text, as its renderers'
// preferences give it: the desktop's settings, with fonts' embedded bitmaps
// on, finished as below. PresentedLinuxFontSetTest holds this to each set's
// fontconfig rules.
CONTENT_EXPORT gfx::FontRenderParams LinuxRendererTextSettings(
    std::string_view font_set,
    float device_scale_factor);

// The end of gfx::GetFontRenderParams on Linux, after fontconfig's answer:
// full hinting, without subpixel rendering or positions, for text that is
// not antialiased; else glyphs at subpixel positions, and so without
// hinting, above a scale of 1, unless --disable-font-subpixel-positioning
// leaves both as `params` gives them.
CONTENT_EXPORT void FinishLinuxRenderParams(gfx::FontRenderParams& params,
                                            float device_scale_factor);

// Chrome on Linux's default font for a generic family and a script
// (chrome/app/resources/locale_settings_linux.grd at Chrome 154), which no
// translation changes. A value starting with a comma is a list, of which
// Chrome takes the first family installed, else its first. Zyyy, every
// script, is the generic family's default.
struct LinuxFontDefault {
  GenericFamily generic;
  std::string_view script;
  std::string_view value;
};
CONTENT_EXPORT base::span<const LinuxFontDefault> LinuxFontDefaults();

// Whether a font set has a family that one of those lists names, which the
// list then takes. PresentedLinuxFontSetTest holds this to each set's own
// fonts.
CONTENT_EXPORT bool LinuxFontSetHasDefault(std::string_view font_set,
                                           std::string_view family);

}  // namespace xrio

#endif  // XRIO_BROWSER_LINUX_FONTS_H_

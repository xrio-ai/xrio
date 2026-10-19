// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_FONT_PREFERENCES_H_
#define XRIO_BROWSER_FONT_PREFERENCES_H_

#include <string_view>

namespace xrio {

// The generic families Chrome sets a font for, for each script.
enum class GenericFamily {
  kStandard,
  kFixed,
  kSerif,
  kSansSerif,
  kCursive,
  kFantasy,
  kMath,
};

// The smallest font size Chrome sets, and the smallest size it lets a page's
// text scale to.
struct MinimumFontSizes {
  int minimum_font_size;
  int minimum_logical_font_size;
};

// The minimum sizes for a browser locale, which Chrome's locale settings
// give alike on Windows and Linux (chrome/app/resources/
// locale_settings_win.grd and locale_settings_linux.grd, with their
// translations, at Chrome 154).
MinimumFontSizes MinimumFontSizesFor(std::string_view locale);

}  // namespace xrio

#endif  // XRIO_BROWSER_FONT_PREFERENCES_H_

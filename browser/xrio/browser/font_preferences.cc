// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/font_preferences.h"

#include <string_view>

namespace xrio {
namespace {

struct LocaleMinimumFontSizes {
  std::string_view locale;
  MinimumFontSizes sizes;
};

constexpr LocaleMinimumFontSizes kLocaleMinimumFontSizes[] = {
    {"ar", {10, 10}},    {"fa", {10, 10}}, {"ja", {10, 10}},
    {"ko", {10, 10}},    {"th", {10, 10}}, {"zh-CN", {12, 12}},
    {"zh-TW", {12, 12}},
};

}  // namespace

MinimumFontSizes MinimumFontSizesFor(std::string_view locale) {
  for (const auto& entry : kLocaleMinimumFontSizes) {
    if (entry.locale == locale) {
      return entry.sizes;
    }
  }
  return {0, 6};
}

}  // namespace xrio

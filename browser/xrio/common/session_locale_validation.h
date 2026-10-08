// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_LOCALE_VALIDATION_H_
#define XRIO_COMMON_SESSION_LOCALE_VALIDATION_H_

#include <optional>
#include <string_view>

#include "base/i18n/tag_converters.h"
#include "third_party/icu/source/common/unicode/locid.h"

namespace xrio {

// Admission and startup use the same native syntax and locale conversion.
inline std::optional<base::i18n::LanguageTag> ParseSessionLocale(
    std::string_view tag) {
  UErrorCode status = U_ZERO_ERROR;
  const auto locale = icu::Locale::forLanguageTag(tag, status);
  if (tag.empty() || U_FAILURE(status) || locale.isBogus()) {
    return std::nullopt;
  }
  return base::i18n::GetLanguageTagFromString(tag);
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_LOCALE_VALIDATION_H_

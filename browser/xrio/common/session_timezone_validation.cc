// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_timezone_validation.h"

#include "third_party/icu/source/i18n/unicode/timezone.h"

namespace xrio {

bool IsValidSessionTimezone(const std::string& timezone) {
  UErrorCode status = U_ZERO_ERROR;
  icu::UnicodeString iana_id;
  icu::TimeZone::getIanaID(icu::UnicodeString::fromUTF8(timezone), iana_id,
                           status);
  return U_SUCCESS(status);
}

}  // namespace xrio

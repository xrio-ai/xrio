// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_TIMEZONE_VALIDATION_H_
#define XRIO_COMMON_SESSION_TIMEZONE_VALIDATION_H_

#include <string>

namespace xrio {

// Accepts zones and aliases in the pinned IANA data, excluding custom GMT
// offsets.
bool IsValidSessionTimezone(const std::string& timezone);

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_TIMEZONE_VALIDATION_H_

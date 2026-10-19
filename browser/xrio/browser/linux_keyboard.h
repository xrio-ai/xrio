// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_LINUX_KEYBOARD_H_
#define XRIO_BROWSER_LINUX_KEYBOARD_H_

#include <string>
#include <string_view>

#include "base/containers/flat_map.h"
#include "content/common/content_export.h"

namespace xrio {

// The keyboard layout map Chrome on Linux gives pages for a Persona's XKB
// layout: each writing-system key's DOM code with the character it types
// unshifted. The US layout has 48 of them: XKB's US layout types nothing on
// IntlYen, which Chrome's own table of writing-system keys lists.
CONTENT_EXPORT base::flat_map<std::string, std::string> LinuxKeyboardLayoutMap(
    std::string_view layout);

}  // namespace xrio

#endif  // XRIO_BROWSER_LINUX_KEYBOARD_H_

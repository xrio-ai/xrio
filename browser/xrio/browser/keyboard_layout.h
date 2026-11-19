// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_KEYBOARD_LAYOUT_H_
#define XRIO_BROWSER_KEYBOARD_LAYOUT_H_

#include <optional>
#include <string>

#include "base/containers/flat_map.h"
#include "content/common/content_export.h"
#include "xrio/common/persona.h"

namespace xrio {

// The keyboard layout map Chrome gives pages on the Persona's operating system
// for its layout: each writing-system key's DOM code with the character it
// types unshifted. A Windows Persona names no layout and has the US one; a
// Linux Persona names its XKB layout, which its schema admits only as the US
// one. Both US layouts give 48 keys and type nothing on IntlYen, which Chrome's
// own table of writing-system keys lists. They differ on IntlBackslash, the
// key an ISO keyboard has beside its left Shift: Windows' types a backslash
// there, XKB's "<". nullopt for a Persona of another operating system.
CONTENT_EXPORT std::optional<base::flat_map<std::string, std::string>>
KeyboardLayoutMap(const Persona& persona);

}  // namespace xrio

#endif  // XRIO_BROWSER_KEYBOARD_LAYOUT_H_

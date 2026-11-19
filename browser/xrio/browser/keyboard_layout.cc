// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/keyboard_layout.h"

#include <string_view>

#include "base/check_op.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"

namespace xrio {

std::optional<base::flat_map<std::string, std::string>> KeyboardLayoutMap(
    const Persona& persona) {
  std::string_view intl_backslash;
  if (persona.linux_desktop) {
    // The Persona's schema admits the US layout alone.
    CHECK_EQ(persona.linux_desktop->keyboard_layout, "us");
    intl_backslash = "<";
  } else if (persona.operating_system.name == "windows") {
    intl_backslash = "\\";
  } else {
    return std::nullopt;
  }
  base::flat_map<std::string, std::string> map = {
      {"Backquote", "`"},
      {"Backslash", "\\"},
      {"BracketLeft", "["},
      {"BracketRight", "]"},
      {"Comma", ","},
      {"Equal", "="},
      {"IntlBackslash", std::string(intl_backslash)},
      {"Minus", "-"},
      {"Period", "."},
      {"Quote", "'"},
      {"Semicolon", ";"},
      {"Slash", "/"},
  };
  for (char digit = '0'; digit <= '9'; ++digit) {
    map.emplace(base::StrCat({"Digit", std::string(1, digit)}),
                std::string(1, digit));
  }
  for (char letter = 'A'; letter <= 'Z'; ++letter) {
    map.emplace(base::StrCat({"Key", std::string(1, letter)}),
                std::string(1, base::ToLowerASCII(letter)));
  }
  return map;
}

}  // namespace xrio

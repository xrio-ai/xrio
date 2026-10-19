// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/linux_keyboard.h"

#include "base/check_op.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"

namespace xrio {

base::flat_map<std::string, std::string> LinuxKeyboardLayoutMap(
    std::string_view layout) {
  // The Persona's schema admits the US layout alone.
  CHECK_EQ(layout, "us");
  base::flat_map<std::string, std::string> map = {
      {"Backquote", "`"},     {"Backslash", "\\"}, {"BracketLeft", "["},
      {"BracketRight", "]"},  {"Comma", ","},      {"Equal", "="},
      {"IntlBackslash", "<"}, {"Minus", "-"},      {"Period", "."},
      {"Quote", "'"},         {"Semicolon", ";"},  {"Slash", "/"},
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

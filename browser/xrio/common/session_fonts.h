// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_FONTS_H_
#define XRIO_COMMON_SESSION_FONTS_H_

#include <optional>
#include <string>
#include <string_view>

#include "base/command_line.h"
#include "base/containers/flat_map.h"
#include "base/containers/span.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"

namespace xrio {

// Given to every renderer of a Session. Its value lists, in lowercase, the
// names of the faces the renderer draws wider than their fonts' design, each
// with its factor, `name=factor`, separated by semicolons: a Session
// presents Consolas with a font of another advance, drawn as wide as
// Consolas.
inline constexpr char kSessionFontsSwitch[] = "session-fonts";

// The normal width, of the nine CSS and DirectWrite numbers, from
// ultra-condensed to ultra-expanded.
inline constexpr int kNormalFontWidth = 5;

// A suffix Chrome on Windows strips from a name it finds no family by, to
// look for the family in that weight or width
// (third_party/blink/renderer/platform/fonts/win/font_cache_skia_win.cc).
struct FontNameSuffix {
  std::string_view suffix;
  int value;
};
inline constexpr FontNameSuffix kFontWeightSuffixes[] = {
    {" thin", 100},      {" extralight", 200}, {" ultralight", 200},
    {" light", 300},     {" regular", 400},    {" medium", 500},
    {" demibold", 600},  {" semibold", 600},   {" extrabold", 800},
    {" ultrabold", 800}, {" black", 900},      {" heavy", 900},
};
inline constexpr FontNameSuffix kFontWidthSuffixes[] = {
    {" ultracondensed", 1}, {" extracondensed", 2}, {" condensed", 3},
    {" narrow", 3},         {" semicondensed", 4},  {" semiexpanded", 6},
    {" expanded", 7},       {" extraexpanded", 8},  {" ultraexpanded", 9},
};

// A name without the weight or width suffix it ends in, as Chrome on Windows
// strips it: a weight first, and a width only from a name without one.
struct StrippedFontName {
  std::string_view family;
  std::optional<int> weight;
  std::optional<int> width;
};
inline std::optional<StrippedFontName> StripFontNameSuffix(
    std::string_view name) {
  const std::string lower = base::ToLowerASCII(name);
  const auto find =
      [&](base::span<const FontNameSuffix> suffixes) -> const FontNameSuffix* {
    for (const auto& suffix : suffixes) {
      if (lower.ends_with(suffix.suffix)) {
        return &suffix;
      }
    }
    return nullptr;
  };
  if (const auto* weight = find(kFontWeightSuffixes)) {
    return StrippedFontName{name.substr(0, name.size() - weight->suffix.size()),
                            weight->value, std::nullopt};
  }
  if (const auto* width = find(kFontWidthSuffixes)) {
    return StrippedFontName{name.substr(0, name.size() - width->suffix.size()),
                            std::nullopt, width->value};
  }
  return std::nullopt;
}

// Reads the switch's value; entries that are not a name and a positive
// factor are left out.
inline base::flat_map<std::string, float> ParseSessionFontScales(
    std::string_view value) {
  base::flat_map<std::string, float> scales;
  for (const auto entry : base::SplitStringPiece(
           value, ";", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    const size_t equals = entry.rfind('=');
    double factor = 0;
    if (equals != std::string_view::npos && equals > 0 &&
        base::StringToDouble(entry.substr(equals + 1), &factor) && factor > 0) {
      scales.emplace(base::ToLowerASCII(entry.substr(0, equals)),
                     static_cast<float>(factor));
    }
  }
  return scales;
}

// Whether this process is a renderer of a Session, whose fonts come from the
// Session's own font services.
inline bool IsSessionFontRenderer() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  return command_line.GetSwitchValueASCII("type") == "renderer" &&
         command_line.HasSwitch(kSessionFontsSwitch);
}

// The factor `scales` gives a name, found as Chrome on Windows finds the
// family: by the name, else by the name without the weight or width suffix
// it ends in. 1 for every other name.
inline float FindSessionFontScale(
    const base::flat_map<std::string, float>& scales,
    std::string_view name) {
  if (scales.empty()) {
    return 1;
  }
  if (const auto it = scales.find(base::ToLowerASCII(name));
      it != scales.end()) {
    return it->second;
  }
  if (const auto stripped = StripFontNameSuffix(name)) {
    if (const auto it = scales.find(base::ToLowerASCII(stripped->family));
        it != scales.end()) {
      return it->second;
    }
  }
  return 1;
}

// The factor by which a renderer widens the family or local() face a page
// names: 1 outside a Session's renderer, and for every name not to widen.
inline float GetSessionFontScale(std::string_view name) {
  static const base::NoDestructor<base::flat_map<std::string, float>> scales(
      [] {
        return IsSessionFontRenderer()
                   ? ParseSessionFontScales(
                         base::CommandLine::ForCurrentProcess()
                             ->GetSwitchValueASCII(kSessionFontsSwitch))
                   : base::flat_map<std::string, float>();
      }());
  return FindSessionFontScale(*scales, name);
}

// The name Blink gives the platform data of a face local() found, so that a
// face to widen keeps the name its factor is found by. Blink leaves it empty
// otherwise.
inline std::string SessionLocalFaceName(std::string_view unique_name) {
  return GetSessionFontScale(unique_name) != 1 ? std::string(unique_name)
                                               : std::string();
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_FONTS_H_

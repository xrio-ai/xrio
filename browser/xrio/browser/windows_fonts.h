// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_WINDOWS_FONTS_H_
#define XRIO_BROWSER_WINDOWS_FONTS_H_

#include <cstdint>
#include <optional>
#include <string_view>

#include "base/containers/span.h"

namespace xrio {

// The open fonts Xrio bundles in the xrio_fonts directory beside the browser
// (browser/fonts/sources.txt). Each stands in for the Windows families of its
// kind or script; a few have the metrics of the family they stand in for.
enum class StandIn {
  kLiberationSans,   // Arial's metrics
  kLiberationSerif,  // Times New Roman's
  kLiberationMono,   // Courier New's
  kCarlito,          // Calibri's
  kCaladea,          // close to Cambria's
  kSelawik,          // Segoe UI's light, semilight and regular faces'
  kGelasio,          // Georgia's, but for its ligatures
  kCascadiaCode,     // Cascadia Code itself
  kCascadiaMono,     // Cascadia Mono itself
  kBizUdGothic,      // the Japanese pack's BIZ UDGothic, and Consolas
  kBizUdPGothic,
  kBizUdMincho,
  kBizUdPMincho,
  kNotoSans,
  kNotoSerif,
  kNotoSansMono,
  kAnton,
  kComicNeue,
  kNotoSansSymbols,
  kNotoSansSymbols2,
  kNotoSansMath,
  kNotoSansCjkJp,
  kNotoSansCjkKr,
  kNotoSansCjkSc,
  kNotoSansCjkTc,
  kNotoSansMonoCjkKr,
  kNotoSansMonoCjkTc,
  kNotoSansMonoCjkHk,
  kNotoSansArabic,
  kNotoNaskhArabic,
  kNotoSerifHebrew,
  kNotoSansDevanagari,
  kNotoSansBengali,
  kNotoSansGujarati,
  kNotoSansGurmukhi,
  kNotoSansKannada,
  kNotoSansMalayalam,
  kNotoSansOriya,
  kNotoSansSinhala,
  kNotoSansTamil,
  kNotoSansTelugu,
  kNotoSansThai,
  kNotoSerifThai,
  kNotoSansLao,
  kNotoSansKhmer,
  kNotoSansMyanmar,
  kNotoSansEthiopic,
  kNotoSansCherokee,
  kNotoSansCanadianAboriginal,
  kNotoSansSyriac,
  kNotoSansMongolian,
  kNotoSerifTibetan,
  kNotoSansYi,
  kNotoSansTaiLe,
  kNotoSansNewTaiLue,
  kNotoSansPhagsPa,
  kNotoSansJavanese,
  kNotoSansThaana,
  kNotoSansGeorgian,
  kNotoSansArmenian,
  kNotoSansTifinagh,
  kNotoSansNKo,
  kNotoSansVai,
  kNotoSansOsmanya,
  kNotoSansOlChiki,
  kNotoSansBuginese,
  kNotoSansMeeteiMayek,
  kNotoSansLisu,
  kNotoSansSoraSompeng,
};

// A face of a bundled font file: the file, its index in a collection, and
// the styles it can draw. A variable font draws every weight and width
// between its axes' ends; a static one, a single style.
struct StandInFace {
  StandIn stand_in;
  std::string_view file;
  int ttc_index;
  int min_weight;
  int max_weight;
  // As the wdth axis has it: 100 is normal, 75 condensed.
  float min_width;
  float max_width;
  bool italic;
};

// Every bundled face. A stand-in's faces are its consecutive entries.
base::span<const StandInFace> StandInFaces();

// Bundled faces to look in for a character no family a page asked for has,
// in the order Windows' own fallback fonts would be tried: scripts first,
// then Latin and symbols.
base::span<const StandIn> FallbackStandIns();

// The Windows releases that install a family.
enum WindowsRelease : uint8_t {
  kWindows10 = 1 << 0,
  kWindows11 = 1 << 1,
};

// A face Windows installs, as Chrome 154 lists it on Windows 11: its family,
// the name of its style, and the full and PostScript names `local()` finds
// it by. Faces are grouped by family.
struct WindowsFace {
  std::string_view family;
  uint8_t releases;
  StandIn stand_in;
  std::string_view style;
  std::string_view full_name;
  std::string_view postscript_name;
};
base::span<const WindowsFace> WindowsFaces();

// A face a Windows language font pack installs, by the Persona's name for
// the pack. No device with a pack was measured. The BIZ UD faces take the
// bundled files' names, Morisawa's open release of the families the Japanese
// pack installs, which may name and draw them otherwise; every other family
// is taken to have one regular face named as Microsoft names the family.
struct WindowsPackFace {
  std::string_view pack;
  std::string_view family;
  StandIn stand_in;
  std::string_view style;
  std::string_view full_name;
  std::string_view postscript_name;
};
base::span<const WindowsPackFace> WindowsPackFaces();

// A name of a family in a language other than English, which Chrome on
// Windows finds the family by, such as "微软雅黑" for Microsoft YaHei.
struct WindowsFamilyAlias {
  std::string_view alias;
  std::string_view family;
};
base::span<const WindowsFamilyAlias> WindowsFamilyAliases();

// A face's full name in a language other than English, which local() finds
// the face by on Windows, with the face's PostScript name.
struct WindowsLocalizedFace {
  std::string_view full_name;
  std::string_view postscript_name;
};
base::span<const WindowsLocalizedFace> WindowsLocalizedFaces();

// The stand-in for a family other software installs, such as Office, chosen
// by its kind; null for a family this table does not know.
std::optional<StandIn> KnownFamilyStandIn(std::string_view family);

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

// One of Chrome's default font settings on Windows: a generic family and the
// script it applies to, Zyyy for any, set to a family, or to a list starting
// with a comma, from which Chrome takes the first family installed. A
// default with a `locale` is that browser locale's translation, which
// replaces the generic family's default for every script, Zyyy.
struct WindowsFontDefault {
  GenericFamily generic;
  std::string_view script;
  std::string_view value;
  std::string_view locale;
};
base::span<const WindowsFontDefault> WindowsFontDefaults();

// The smallest font size Chrome on Windows sets, and the smallest size it
// lets a page's text scale to, for a browser locale.
struct WindowsMinimumFontSize {
  std::string_view locale;
  int minimum_font_size;
  int minimum_logical_font_size;
};
base::span<const WindowsMinimumFontSize> WindowsMinimumFontSizes();

// The families Chrome on Windows tries first for a character of a script, by
// its four-letter ISO 15924 code, in order. Han characters use the list of
// the script their language writes them in: Jpan, Kore, Hans or Hant.
base::span<const std::string_view> WindowsFallbackFamilies(
    std::string_view script);

}  // namespace xrio

#endif  // XRIO_BROWSER_WINDOWS_FONTS_H_

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_fonts.h"

#include <algorithm>
#include <array>
#include <cstdlib>
#include <string>
#include <string_view>
#include <utility>

#include "base/base_paths.h"
#include "base/check.h"
#include "base/containers/fixed_flat_map.h"
#include "base/containers/flat_set.h"
#include "base/functional/function_ref.h"
#include "base/i18n/case_conversion.h"
#include "base/path_service.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "build/build_config.h"
#include "third_party/blink/public/common/font_access/font_enumeration_table.pb.h"
#include "third_party/blink/public/common/renderer_preferences/renderer_preferences.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "third_party/icu/source/common/unicode/uchar.h"
#include "third_party/icu/source/common/unicode/uscript.h"
#include "ui/gfx/font_render_params.h"
#include "xrio/browser/font_preferences.h"
#include "xrio/browser/linux_fonts.h"
#include "xrio/common/session_fonts.h"

namespace xrio {
namespace {

// Consolas has no open font with its metrics. BIZ UDGothic stands in for
// it: every ASCII character is 1024 of its 2048 units wide, and drawn
// 1126/1024 times as wide, it has Consolas' advance of 1126 units. Drawn
// wider rather than larger, its outline is set at the size asked for, which
// a whole pixel size keeps exact. Its ascent and descent stay its own.
constexpr std::string_view kConsolas = "Consolas";
constexpr float kConsolasScale = 1126.0f / 1024;

// Windows' bitmap fonts, whose names Blink on Windows replaces with a
// TrueType font's before it looks a family up, and Blink on Linux does not
// (AdjustFamilyNameToAvoidUnsupportedFonts). It replaces Times and Courier
// too, which Blink on Linux finds as alternates of the same families.
constexpr std::pair<std::string_view, std::string_view> kWindowsBitmapFonts[] =
    {{"MS Sans Serif", "Microsoft Sans Serif"},
     {"MS Serif", "Times New Roman"}};

// Windows 11 reports a platformVersion of 13 or more; Windows 10, less.
bool IsWindows11(std::string_view platform_version) {
  int major = 0;
  const auto parts = base::SplitStringPiece(
      platform_version, ".", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  return !parts.empty() && base::StringToInt(parts[0], &major) && major >= 13;
}

// The width of the wdth axis for each width, from ultra-condensed to
// ultra-expanded, as OpenType gives it.
constexpr std::array<float, 9> kWidthPercents = {50,    62.5, 75,  87.5, 100,
                                                 112.5, 125,  150, 200};

int WidthFromPercent(float percent) {
  int width = 1;
  for (size_t i = 0; i < kWidthPercents.size(); ++i) {
    if (kWidthPercents[i] <= percent) {
      width = static_cast<int>(i) + 1;
    }
  }
  return width;
}

struct Style {
  int weight = 400;
  int width = kNormalFontWidth;
  bool italic = false;
};

// A Windows face's style from the words of its name, such as "Light
// SemiCondensed" or "Display Bold Italic". Words that name an optical size
// change none of the three.
Style ParseStyle(std::string_view name) {
  static constexpr auto kWeights =
      base::MakeFixedFlatMap<std::string_view, int>({
          {"black", 900},
          {"bold", 700},
          {"demibold", 600},
          {"extrabold", 800},
          {"extralight", 200},
          {"heavy", 900},
          {"light", 300},
          {"medium", 500},
          {"regular", 400},
          {"semibold", 600},
          {"semilight", 350},
          {"thin", 100},
          {"ultrabold", 800},
          {"ultralight", 200},
      });
  static constexpr auto kWidths =
      base::MakeFixedFlatMap<std::string_view, int>({{"condensed", 3},
                                                     {"expanded", 7},
                                                     {"extracondensed", 2},
                                                     {"extraexpanded", 8},
                                                     {"semicondensed", 4},
                                                     {"semiexpanded", 6},
                                                     {"ultracondensed", 1},
                                                     {"ultraexpanded", 9}});
  Style style;
  for (const auto word : base::SplitStringPiece(
           name, " ", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    const std::string lower = base::ToLowerASCII(word);
    if (const auto weight = kWeights.find(lower); weight != kWeights.end()) {
      style.weight = weight->second;
    } else if (const auto width = kWidths.find(lower); width != kWidths.end()) {
      style.width = width->second;
    } else if (lower == "italic" || lower == "oblique") {
      style.italic = true;
    }
  }
  return style;
}

// The face closest to a style, as CSS matches a family's faces: the width
// first, then the slope, then the weight.
template <typename Candidate, typename StyleOf>
const Candidate* ClosestFace(const std::vector<Candidate>& faces,
                             int weight,
                             int width,
                             bool italic,
                             StyleOf style_of) {
  if (faces.empty()) {
    return nullptr;
  }
  std::vector<const Candidate*> candidates;
  for (const auto& face : faces) {
    candidates.push_back(&face);
  }
  const auto keep = [&](auto&& matches) {
    std::vector<const Candidate*> kept;
    for (const auto* face : candidates) {
      if (matches(style_of(*face))) {
        kept.push_back(face);
      }
    }
    if (!kept.empty()) {
      candidates = std::move(kept);
    }
  };

  // Narrower widths first for a normal or narrower request, wider ones
  // first otherwise.
  int best_width = 0;
  for (const auto* face : candidates) {
    const int w = style_of(*face).width;
    const auto rank = [&](int candidate) {
      const bool preferred_side =
          width <= kNormalFontWidth ? candidate <= width : candidate >= width;
      return std::make_pair(preferred_side ? 0 : 1,
                            std::abs(candidate - width));
    };
    if (!best_width || rank(w) < rank(best_width)) {
      best_width = w;
    }
  }
  keep([&](const Style& style) { return style.width == best_width; });
  keep([&](const Style& style) { return style.italic == italic; });

  const auto weight_rank = [&](int candidate) {
    // CSS Fonts 4, 5.2: from 400 to 500, heavier weights up to 500 first,
    // then lighter ones, then heavier ones; below 400, lighter first; above
    // 500, heavier first.
    if (candidate == weight) {
      return std::make_pair(0, 0);
    }
    if (weight >= 400 && weight <= 500) {
      if (candidate > weight && candidate <= 500) {
        return std::make_pair(1, candidate - weight);
      }
      if (candidate < weight) {
        return std::make_pair(2, weight - candidate);
      }
      return std::make_pair(3, candidate - weight);
    }
    if (weight < 400) {
      return candidate < weight ? std::make_pair(1, weight - candidate)
                                : std::make_pair(2, candidate - weight);
    }
    return candidate > weight ? std::make_pair(1, candidate - weight)
                              : std::make_pair(2, weight - candidate);
  };
  return *std::min_element(candidates.begin(), candidates.end(),
                           [&](const auto* a, const auto* b) {
                             return weight_rank(style_of(*a).weight) <
                                    weight_rank(style_of(*b).weight);
                           });
}

Style StyleOf(const SessionFonts::Face& face) {
  return {face.weight, face.width, face.italic};
}

// A PostScript name for a family that was not measured: its name without
// spaces, as most Windows fonts name their regular face.
std::string PostScriptName(std::string_view family) {
  std::string name;
  base::RemoveChars(family, " ", &name);
  return name;
}

// A name as Windows compares it, ignoring case in every script.
std::string FoldCase(std::string_view name) {
  return base::UTF16ToUTF8(base::i18n::FoldCase(base::UTF8ToUTF16(name)));
}

// The writing of Han characters in a language, by its four-letter script
// code, as Blink finds it (LayoutLocale::GetScriptForHan): Japanese and
// Korean by their language, else the first script or region subtag that
// names one, else Simplified Chinese.
std::string_view HanScript(std::string_view locale) {
  const auto subtags = base::SplitStringPiece(
      locale, "-_", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  if (subtags.empty()) {
    return "Hans";
  }
  const std::string language = base::ToLowerASCII(subtags[0]);
  if (language == "ja") {
    return "Jpan";
  }
  if (language == "ko") {
    return "Kore";
  }
  static constexpr auto kSubtags =
      base::MakeFixedFlatMap<std::string_view, std::string_view>({
          {"hans", "Hans"},
          {"hant", "Hant"},
          {"hk", "Hant"},
          {"jp", "Jpan"},
          {"jpan", "Jpan"},
          {"kore", "Kore"},
          {"kr", "Kore"},
          {"mo", "Hant"},
          {"tw", "Hant"},
      });
  for (size_t i = 1; i < subtags.size(); ++i) {
    if (const auto it = kSubtags.find(base::ToLowerASCII(subtags[i]));
        it != kSubtags.end()) {
      return it->second;
    }
  }
  return "Hans";
}

// Whether Blink writes a language's Arabic text in Nastaliq, as
// LocaleToScriptCodeForFontSelection finds it: by the last script subtag that
// names a script, else by Urdu and Kashmiri. The renderer sends either the
// page's language or the name Blink gives its font manager, "und-Aran".
bool WritesNastaliq(std::string_view locale) {
  const auto subtags = base::SplitStringPiece(
      locale, "-_", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  if (subtags.empty()) {
    return false;
  }
  for (size_t i = subtags.size() - 1; i > 0; --i) {
    if (subtags[i].size() != 4) {
      continue;
    }
    const std::string name(subtags[i]);
    const int32_t code = u_getPropertyValueEnum(UCHAR_SCRIPT, name.c_str());
    if (code != UCHAR_INVALID_CODE && code != USCRIPT_UNKNOWN) {
      return code == USCRIPT_ARABIC_NASTALIQ;
    }
  }
  const std::string language = base::ToLowerASCII(subtags[0]);
  return language == "ur" || language == "ks";
}

// The four-letter script code of a character, as Chrome on Windows chooses
// fallback families by it. Han characters take the writing of their
// language, and Arabic characters Nastaliq's in a language written in it;
// characters of no script, the script of the block they are in, or, for
// symbols, the block itself.
std::string ScriptOf(uint32_t character, std::string_view locale) {
  UErrorCode error = U_ZERO_ERROR;
  UScriptCode script =
      uscript_getScript(static_cast<UChar32>(character), &error);
  if (U_FAILURE(error) || script <= USCRIPT_INHERITED) {
    // As Chrome infers a script from the block (GetScriptBasedOnUnicodeBlock),
    // for Arabic's blocks.
    switch (ublock_getCode(static_cast<UChar32>(character))) {
      case UBLOCK_ARABIC:
      case UBLOCK_ARABIC_SUPPLEMENT:
      case UBLOCK_ARABIC_EXTENDED_A:
      case UBLOCK_ARABIC_EXTENDED_B:
      case UBLOCK_ARABIC_EXTENDED_C:
      case UBLOCK_ARABIC_PRESENTATION_FORMS_A:
      case UBLOCK_ARABIC_PRESENTATION_FORMS_B:
        error = U_ZERO_ERROR;
        script = USCRIPT_ARABIC;
        break;
      default:
        break;
    }
  }
  if (U_SUCCESS(error) && script == USCRIPT_ARABIC && WritesNastaliq(locale)) {
    return "Aran";
  }
  if (U_SUCCESS(error) &&
      (script == USCRIPT_HAN || script == USCRIPT_BOPOMOFO)) {
    return std::string(script == USCRIPT_BOPOMOFO ? "Hant" : HanScript(locale));
  }
  if (U_SUCCESS(error) &&
      (script == USCRIPT_HIRAGANA || script == USCRIPT_KATAKANA ||
       script == USCRIPT_KATAKANA_OR_HIRAGANA)) {
    return "Jpan";
  }
  if (U_FAILURE(error) || script <= USCRIPT_INHERITED) {
    switch (ublock_getCode(static_cast<UChar32>(character))) {
      case UBLOCK_ARROWS:
      case UBLOCK_MATHEMATICAL_OPERATORS:
      case UBLOCK_MISCELLANEOUS_TECHNICAL:
      case UBLOCK_GEOMETRIC_SHAPES:
      case UBLOCK_MISCELLANEOUS_MATHEMATICAL_SYMBOLS_A:
      case UBLOCK_SUPPLEMENTAL_ARROWS_A:
      case UBLOCK_SUPPLEMENTAL_ARROWS_B:
      case UBLOCK_MISCELLANEOUS_MATHEMATICAL_SYMBOLS_B:
      case UBLOCK_SUPPLEMENTAL_MATHEMATICAL_OPERATORS:
      case UBLOCK_MATHEMATICAL_ALPHANUMERIC_SYMBOLS:
      case UBLOCK_ARABIC_MATHEMATICAL_ALPHABETIC_SYMBOLS:
        return "Zmth";
      case UBLOCK_EMOTICONS:
      case UBLOCK_ENCLOSED_ALPHANUMERIC_SUPPLEMENT:
      case UBLOCK_PLAYING_CARDS:
      case UBLOCK_MISCELLANEOUS_SYMBOLS:
      case UBLOCK_MISCELLANEOUS_SYMBOLS_AND_ARROWS:
      case UBLOCK_MISCELLANEOUS_SYMBOLS_AND_PICTOGRAPHS:
      case UBLOCK_TRANSPORT_AND_MAP_SYMBOLS:
      case UBLOCK_ALCHEMICAL_SYMBOLS:
      case UBLOCK_DINGBATS:
        return "Zsym";
      default:
        return "Latn";
    }
  }
  return uscript_getShortName(script);
}

// Where a script's characters are drawn when no presented family has them:
// for Han, the region of Noto Sans CJK that writes them as the language
// does.
std::optional<StandIn> CjkStandIn(std::string_view script) {
  if (script == "Jpan") {
    return StandIn::kNotoSansCjkJp;
  }
  if (script == "Kore" || script == "Hang") {
    return StandIn::kNotoSansCjkKr;
  }
  if (script == "Hant") {
    return StandIn::kNotoSansCjkTc;
  }
  if (script == "Hans") {
    return StandIn::kNotoSansCjkSc;
  }
  return std::nullopt;
}

// The script of a browser locale, whose own per-script defaults Chrome
// leaves unset (chrome/browser/ui/prefs/prefs_tab_helper.cc).
std::string BrowserScript(std::string_view locale) {
  if (locale == "zh-CN") {
    return "Hans";
  }
  if (locale == "zh-TW") {
    return "Hant";
  }
  if (locale == "ko") {
    return "Hang";
  }
  if (locale == "ja") {
    return "Jpan";
  }
  UScriptCode code = USCRIPT_INVALID_CODE;
  UErrorCode error = U_ZERO_ERROR;
  const std::string name(locale);
  if (uscript_getCode(name.c_str(), &code, 1, &error) == 1 &&
      U_SUCCESS(error)) {
    return uscript_getShortName(code);
  }
  return std::string();
}

// The system font on a Windows device of each display language: the font of
// its menus, which `system-ui` sets text in.
std::string_view WindowsSystemFont(std::string_view locale) {
  if (locale == "ja") {
    return "Yu Gothic UI";
  }
  if (locale == "ko") {
    return "Malgun Gothic";
  }
  if (locale == "zh-CN") {
    return "Microsoft YaHei UI";
  }
  if (locale == "zh-TW") {
    return "Microsoft JhengHei UI";
  }
  return "Segoe UI";
}

// A default font setting's family: its value, or for a list, which starts
// with a comma, as gfx::FontList::FirstAvailableOrFirst, the first family
// installed, else the first.
std::string DefaultFamily(std::string_view value,
                          base::FunctionRef<bool(std::string_view)> installed) {
  if (!value.starts_with(",")) {
    return std::string(value);
  }
  const auto families = base::SplitStringPiece(
      value, ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  for (const auto family : families) {
    if (installed(family)) {
      return std::string(family);
    }
  }
  return families.empty() ? std::string() : std::string(families.front());
}

// A generic family's fonts by script, in a page's preferences.
blink::web_pref::ScriptFontFamilyMap& FontFamilyMap(
    blink::web_pref::WebPreferences& preferences,
    GenericFamily generic) {
  switch (generic) {
    case GenericFamily::kStandard:
      return preferences.standard_font_family_map;
    case GenericFamily::kFixed:
      return preferences.fixed_font_family_map;
    case GenericFamily::kSerif:
      return preferences.serif_font_family_map;
    case GenericFamily::kSansSerif:
      return preferences.sans_serif_font_family_map;
    case GenericFamily::kCursive:
      return preferences.cursive_font_family_map;
    case GenericFamily::kFantasy:
      return preferences.fantasy_font_family_map;
    case GenericFamily::kMath:
      return preferences.math_font_family_map;
  }
}

}  // namespace

SessionFonts::Face::Face() = default;
SessionFonts::Face::Face(const Face&) = default;
SessionFonts::Face::Face(Face&&) = default;
SessionFonts::Face& SessionFonts::Face::operator=(const Face&) = default;
SessionFonts::Face& SessionFonts::Face::operator=(Face&&) = default;
SessionFonts::Face::~Face() = default;

SessionFonts::SessionFonts() = default;
SessionFonts::~SessionFonts() = default;

// static
scoped_refptr<const SessionFonts> SessionFonts::Create(
    const Persona& persona,
    std::string_view browser_locale) {
  scoped_refptr<SessionFonts> fonts(new SessionFonts());
  fonts->browser_locale_ = browser_locale;
  fonts->windows_ = persona.operating_system.name == "windows";
  // A Linux Persona's fonts are its desktop's font set, which the Session's
  // font services answer from (linux_font_service.h).
  if (persona.operating_system.name == "linux" && persona.linux_desktop) {
    fonts->linux_font_set_ = persona.linux_desktop->font_set;
    fonts->system_ui_family_ = persona.linux_desktop->system_ui_family;
    fonts->device_scale_factor_ =
        static_cast<float>(persona.display.device_pixel_ratio);
    return fonts;
  }
  // Adds each family of a table of Windows' or a pack's faces, with the
  // faces `keep` accepts, unless a family of its name is already present. A
  // family's entries are consecutive.
  const auto add_families = [&](const auto entries, const auto keep) {
    for (size_t start = 0; start < entries.size();) {
      size_t end = start;
      while (end < entries.size() &&
             entries[end].family == entries[start].family) {
        ++end;
      }
      const float scale =
          entries[start].family == kConsolas ? kConsolasScale : 1;
      std::vector<Face> family;
      for (const auto& entry : entries.subspan(start, end - start)) {
        if (!keep(entry)) {
          continue;
        }
        const Style style = ParseStyle(entry.style);
        Face face = fonts->StandInFaceFor(entry.stand_in, style.weight,
                                          style.width, style.italic, scale);
        face.family = entry.family;
        face.weight = style.weight;
        face.width = style.width;
        face.italic = style.italic;
        face.full_name = entry.full_name;
        face.postscript_name = entry.postscript_name;
        face.style = entry.style;
        family.push_back(std::move(face));
      }
      if (!family.empty() && !fonts->FindFamily(entries[start].family)) {
        fonts->AddFamily(entries[start].family, std::move(family));
      }
      start = end;
    }
  };
  if (fonts->windows_) {
    const uint8_t release =
        IsWindows11(persona.operating_system.platform_version) ? kWindows11
                                                               : kWindows10;
    // A release may have some of a family's faces, as Windows 10 has Sitka
    // without its semibold faces.
    add_families(WindowsFaces(), [&](const WindowsFace& face) {
      return (face.releases & release) != 0;
    });
  }
  for (const auto& pack : persona.fonts.packs) {
    add_families(WindowsPackFaces(), [&](const WindowsPackFace& face) {
      return face.pack == pack;
    });
  }
  // Other software's families have one face each, named after the family.
  const auto add_single_face = [&](std::string_view family, StandIn stand_in) {
    if (fonts->FindFamily(family)) {
      return;
    }
    Face face =
        fonts->StandInFaceFor(stand_in, 400, kNormalFontWidth, false, 1);
    face.family = family;
    face.full_name = family;
    face.postscript_name = PostScriptName(family);
    face.style = "Regular";
    fonts->AddFamily(family, {std::move(face)});
  };
  for (const auto& family : persona.fonts.extra_families) {
    add_single_face(family,
                    KnownFamilyStandIn(family).value_or(StandIn::kNotoSans));
  }
  // The families' names in other languages, and their faces' full names.
  for (const auto& alias : WindowsFamilyAliases()) {
    if (fonts->FindFamily(alias.family)) {
      fonts->family_aliases_.emplace(FoldCase(alias.alias),
                                     FoldCase(alias.family));
    }
  }
  for (const auto& localized : WindowsLocalizedFaces()) {
    if (const Face* face = fonts->MatchLocal(localized.postscript_name)) {
      const Face copy = *face;
      fonts->local_names_.emplace(FoldCase(localized.full_name), copy);
    }
  }
  for (const bool italic : {false, true}) {
    for (const int weight : {400, 700}) {
      fonts->default_faces_.push_back(fonts->StandInFaceFor(
          StandIn::kNotoSans, weight, kNormalFontWidth, italic, 1));
    }
  }
  for (const StandIn stand_in : FallbackStandIns()) {
    fonts->fallback_faces_.emplace(
        stand_in,
        fonts->StandInFaceFor(stand_in, 400, kNormalFontWidth, false, 1));
  }
  for (const StandIn stand_in :
       {StandIn::kNotoSansCjkKr, StandIn::kNotoSansCjkSc,
        StandIn::kNotoSansCjkTc}) {
    fonts->fallback_faces_.emplace(
        stand_in,
        fonts->StandInFaceFor(stand_in, 400, kNormalFontWidth, false, 1));
  }
  fonts->face_table_ = fonts->BuildFaceTable();
  return fonts;
}

// static
base::FilePath SessionFonts::Directory() {
  base::FilePath assets;
  CHECK(base::PathService::Get(base::DIR_ASSETS, &assets));
  return assets.AppendASCII("xrio_fonts");
}

void SessionFonts::AddFamily(std::string_view name, std::vector<Face> faces) {
  for (const auto& face : faces) {
    local_names_.emplace(FoldCase(face.full_name), face);
    local_names_.emplace(FoldCase(face.postscript_name), face);
  }
  families_.emplace(FoldCase(name), std::move(faces));
}

const std::vector<SessionFonts::Face>* SessionFonts::FindFamily(
    std::string_view name) const {
  std::string key = FoldCase(name);
  if (const auto alias = family_aliases_.find(key);
      alias != family_aliases_.end()) {
    key = alias->second;
  }
  const auto it = families_.find(key);
  return it == families_.end() ? nullptr : &it->second;
}

size_t SessionFonts::FileIndex(std::string_view file) {
  const auto it = std::ranges::find(files_, file);
  if (it != files_.end()) {
    return static_cast<size_t>(it - files_.begin());
  }
  files_.emplace_back(file);
  return files_.size() - 1;
}

SessionFonts::Face SessionFonts::StandInFaceFor(StandIn stand_in,
                                                int weight,
                                                int width,
                                                bool italic,
                                                float scale) {
  // Each bundled face as close as it can draw the style: a variable font
  // reaches any weight and width between its axes' ends.
  struct Candidate {
    size_t face;
    Style style;
  };
  const auto faces = StandInFaces();
  std::vector<Candidate> candidates;
  const float width_percent = kWidthPercents[std::clamp(width, 1, 9) - 1];
  for (size_t i = 0; i < faces.size(); ++i) {
    const StandInFace& face = faces[i];
    if (face.stand_in == stand_in) {
      candidates.push_back(
          {i,
           {std::clamp(weight, face.min_weight, face.max_weight),
            WidthFromPercent(
                std::clamp(width_percent, face.min_width, face.max_width)),
            face.italic}});
    }
  }
  const Candidate* closest =
      ClosestFace(candidates, weight, width, italic,
                  [](const Candidate& candidate) { return candidate.style; });
  CHECK(closest);
  const StandInFace& face = faces[closest->face];
  Face result;
  result.weight = weight;
  result.width = width;
  result.italic = italic;
  result.file = FileIndex(face.file);
  result.ttc_index = face.ttc_index;
  if (face.min_weight < face.max_weight) {
    result.weight_axis = closest->style.weight;
  }
  if (face.min_width < face.max_width) {
    result.width_axis =
        std::clamp(width_percent, face.min_width, face.max_width);
  }
  result.scale = scale;
  return result;
}

const SessionFonts::Face* SessionFonts::MatchFamily(std::string_view family,
                                                    int weight,
                                                    int width,
                                                    bool italic) const {
  if (windows_) {
    for (const auto& [bitmap, truetype] : kWindowsBitmapFonts) {
      if (base::EqualsCaseInsensitiveASCII(family, bitmap)) {
        family = truetype;
        break;
      }
    }
  }
  if (const auto* faces = FindFamily(family)) {
    return ClosestFace(*faces, weight, width, italic, StyleOf);
  }
  const auto stripped = StripFontNameSuffix(family);
  if (!stripped) {
    return nullptr;
  }
  const auto* faces = FindFamily(stripped->family);
  return faces ? ClosestFace(*faces, stripped->weight.value_or(weight),
                             stripped->width.value_or(width), italic, StyleOf)
               : nullptr;
}

const SessionFonts::Face* SessionFonts::MatchLocal(
    std::string_view name) const {
  const auto it = local_names_.find(FoldCase(name));
  return it == local_names_.end() ? nullptr : &it->second;
}

SessionFonts::Face SessionFonts::Default(int weight,
                                         int width,
                                         bool italic) const {
  if (windows_) {
    // DirectWrite's default is the font of the system's messages, which is
    // its menus' font.
    if (const Face* face = MatchFamily(WindowsSystemFont(browser_locale_),
                                       weight, width, italic)) {
      return *face;
    }
  }
  return *ClosestFace(default_faces_, weight, width, italic, StyleOf);
}

std::vector<const SessionFonts::Face*> SessionFonts::FallbackFaces(
    uint32_t character,
    std::string_view locale) const {
  const std::string script = ScriptOf(character, locale);
  std::vector<const Face*> faces;
  if (windows_) {
    for (const auto family : WindowsFallbackFamilies(script)) {
      if (const Face* face =
              MatchFamily(family, 400, kNormalFontWidth, false)) {
        faces.push_back(face);
      }
    }
  }
  if (const auto cjk = CjkStandIn(script)) {
    faces.push_back(&fallback_faces_.at(*cjk));
  }
  for (const StandIn stand_in : FallbackStandIns()) {
    faces.push_back(&fallback_faces_.at(stand_in));
  }
  return faces;
}

std::vector<std::string> SessionFonts::FamilyNames() const {
  std::vector<std::string> names;
  for (const auto& [lower, faces] : families_) {
    names.push_back(faces.front().family);
  }
  return names;
}

base::ReadOnlySharedMemoryRegion SessionFonts::FaceTable() const {
  return face_table_.Duplicate();
}

base::ReadOnlySharedMemoryRegion SessionFonts::BuildFaceTable() const {
  blink::FontEnumerationTable table;
  base::flat_map<std::string_view, const Face*> faces;
  for (const auto& [lower, family] : families_) {
    for (const auto& face : family) {
      faces.emplace(face.postscript_name, &face);
    }
  }
  // Byte-wise by PostScript name, as Chrome sorts the table it lists.
  for (const auto& [postscript_name, face] : faces) {
    auto* entry = table.add_fonts();
    entry->set_postscript_name(face->postscript_name);
    entry->set_full_name(face->full_name);
    entry->set_family(face->family);
    entry->set_style(face->style);
  }
  base::MappedReadOnlyRegion region =
      base::ReadOnlySharedMemoryRegion::Create(table.ByteSizeLong());
  if (!region.IsValid() ||
      !table.SerializeToArray(region.mapping.memory(),
                              static_cast<int>(region.mapping.size()))) {
    return base::ReadOnlySharedMemoryRegion();
  }
  return std::move(region.region);
}

void SessionFonts::ApplyWebPreferences(
    blink::web_pref::WebPreferences& preferences) const {
  if (!windows_ && linux_font_set_.empty()) {
    return;
  }
  for (const auto generic :
       {GenericFamily::kStandard, GenericFamily::kFixed, GenericFamily::kSerif,
        GenericFamily::kSansSerif, GenericFamily::kCursive,
        GenericFamily::kFantasy, GenericFamily::kMath}) {
    FontFamilyMap(preferences, generic).clear();
  }
  // Chrome sets no default for the browser locale's own script, whose text
  // then takes the defaults of every script.
  const std::string browser_script = BrowserScript(browser_locale_);
  if (!linux_font_set_.empty()) {
    const auto installed = [&](std::string_view family) {
      return LinuxFontSetHasDefault(linux_font_set_, family);
    };
    for (const auto& entry : LinuxFontDefaults()) {
      if (entry.script == browser_script) {
        continue;
      }
      FontFamilyMap(preferences, entry.generic)[std::string(entry.script)] =
          base::UTF8ToUTF16(DefaultFamily(entry.value, installed));
    }
  } else {
    const auto installed = [&](std::string_view family) {
      return FindFamily(family) != nullptr;
    };
    const auto defaults = WindowsFontDefaults();
    for (const auto& entry : defaults) {
      if (!entry.locale.empty() && entry.locale != browser_locale_) {
        continue;
      }
      // A translation for the browser locale replaces the default.
      if (entry.locale.empty() &&
          std::ranges::any_of(defaults, [&](const WindowsFontDefault& other) {
            return other.locale == browser_locale_ &&
                   other.generic == entry.generic &&
                   other.script == entry.script;
          })) {
        continue;
      }
      if (entry.script == browser_script) {
        continue;
      }
      FontFamilyMap(preferences, entry.generic)[std::string(entry.script)] =
          base::UTF8ToUTF16(DefaultFamily(entry.value, installed));
    }
  }
  const MinimumFontSizes sizes = MinimumFontSizesFor(browser_locale_);
  preferences.minimum_font_size = sizes.minimum_font_size;
  preferences.minimum_logical_font_size = sizes.minimum_logical_font_size;
}

void SessionFonts::ApplyRendererPreferences(
    blink::RendererPreferences& preferences) const {
  if (!linux_font_set_.empty()) {
    // Chrome on Linux draws text as its desktop does, and sets system-ui in
    // the desktop's interface font.
    const gfx::FontRenderParams settings =
        LinuxRendererTextSettings(linux_font_set_, device_scale_factor_);
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
    preferences.system_font_family_name = system_ui_family_;
#endif
    preferences.should_antialias_text = settings.antialiasing;
    preferences.hinting = settings.hinting;
    preferences.subpixel_rendering = settings.subpixel_rendering;
    preferences.use_subpixel_positioning = settings.subpixel_positioning;
    preferences.use_autohinter = settings.autohinter;
    preferences.use_bitmaps = settings.use_bitmaps;
    return;
  }
  // The renderer reads system-ui's family from its preferences only on Linux
  // and ChromeOS; a Windows build's renderer asks the machine.
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  preferences.system_font_family_name =
      windows_ ? std::string(WindowsSystemFont(browser_locale_))
               : std::string();
#endif
  // Windows lays text out with DirectWrite's natural advances, unrounded,
  // which Blink uses on Linux only with subpixel positioning and no hinting.
  preferences.use_subpixel_positioning = true;
  preferences.hinting = gfx::FontRenderParams::HINTING_NONE;
  preferences.use_autohinter = false;
  preferences.use_bitmaps = false;
}

std::string SessionFonts::ScaleSwitchValue() const {
  // A name that is both a family's and a face's is listed once.
  base::flat_set<std::string> entries;
  const auto add = [&](std::string_view name, float scale) {
    // The renderer reads the switch as ASCII; Consolas' names all are.
    if (!base::IsStringASCII(name)) {
      return;
    }
    entries.insert(base::StrCat(
        {base::ToLowerASCII(name), "=", base::NumberToString(scale)}));
  };
  for (const auto& [name, faces] : families_) {
    if (faces.front().scale != 1) {
      add(name, faces.front().scale);
    }
  }
  for (const auto& [name, face] : local_names_) {
    if (face.scale != 1) {
      add(name, face.scale);
    }
  }
  return base::JoinString(
      std::vector<std::string>(entries.begin(), entries.end()), ";");
}

}  // namespace xrio

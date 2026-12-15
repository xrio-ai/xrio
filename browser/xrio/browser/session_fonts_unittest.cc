// SPDX-License-Identifier: AGPL-3.0-only
#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/strings/string_split.h"
#include "base/task/thread_pool.h"
#include "base/test/scoped_command_line.h"
#include "base/test/test_future.h"
#include "base/threading/thread_restrictions.h"
#include "components/services/font/public/mojom/font_service.mojom.h"
#include "components/services/font_data/public/mojom/font_data_service.mojom.h"
#include "content/public/common/content_switches.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/bindings/sync_call_restrictions.h"
#include "services/service_manager/public/cpp/binder_registry.h"
#include "skia/ext/font_utils.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/font_access/font_enumeration_table.pb.h"
#include "third_party/blink/public/common/renderer_preferences/renderer_preferences.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "third_party/skia/include/core/SkFontArguments.h"
#include "third_party/skia/include/core/SkFontMgr.h"
#include "third_party/skia/include/core/SkTypeface.h"
#include "ui/gfx/font_render_params.h"
#include "xrio/browser/session_font_service.h"
#include "xrio/browser/session_fonts.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/windows_fonts.h"
#include "xrio/common/session_fonts.h"
#include "xrio/renderer/session_local_fonts.h"

namespace content {
namespace {

using testing::Contains;
using testing::Not;
using xrio::kNormalFontWidth;
using xrio::SessionFonts;

// Windows 11 26H2, the release measured, or Windows 10.
xrio::Persona WindowsPersona(std::string platform_version = "19.0.0") {
  xrio::Persona persona;
  persona.operating_system.name = "windows";
  persona.operating_system.platform_version = std::move(platform_version);
  return persona;
}

scoped_refptr<const SessionFonts> Fonts(const xrio::Persona& persona,
                                        std::string_view locale = "de") {
  return SessionFonts::Create(persona, locale);
}

std::string FileOf(const SessionFonts& fonts, const SessionFonts::Face& face) {
  return fonts.files()[face.file];
}

// A found face's file, family, full name or collection index, or "none" (-1)
// where the lookup found no face, so that a failed lookup fails its
// expectation rather than the test process.
std::string FileOf(const SessionFonts& fonts, const SessionFonts::Face* face) {
  return face ? FileOf(fonts, *face) : "none";
}
std::string FamilyOf(const SessionFonts::Face* face) {
  return face ? face->family : "none";
}
std::string FullNameOf(const SessionFonts::Face* face) {
  return face ? face->full_name : "none";
}
int TtcIndexOf(const SessionFonts::Face* face) {
  return face ? face->ttc_index : -1;
}

class SessionFontsTest : public testing::Test {
 private:
  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionFontsTest, FindsWindowsFamiliesAsChromeOnWindowsDoes) {
  const auto fonts = Fonts(WindowsPersona());

  const auto* arial = fonts->MatchFamily("arial", 400, kNormalFontWidth, false);
  ASSERT_TRUE(arial);
  EXPECT_EQ(arial->family, "Arial");
  EXPECT_EQ(arial->full_name, "Arial");
  EXPECT_EQ(FileOf(*fonts, *arial), "LiberationSans-Regular.ttf");

  // Arial's black face is in the Arial family, and "Arial Black" finds it
  // by the weight its name ends with.
  for (const auto* black :
       {fonts->MatchFamily("Arial", 900, kNormalFontWidth, false),
        fonts->MatchFamily("Arial Black", 400, kNormalFontWidth, false)}) {
    ASSERT_TRUE(black);
    EXPECT_EQ(black->full_name, "Arial Black");
  }
  const auto* light =
      fonts->MatchFamily("Segoe UI Light", 400, kNormalFontWidth, false);
  ASSERT_TRUE(light);
  EXPECT_EQ(light->full_name, "Segoe UI Light");
  EXPECT_EQ(FileOf(*fonts, *light), "selawkl.ttf");
  const auto* narrow =
      fonts->MatchFamily("Arial Narrow", 400, kNormalFontWidth, false);
  ASSERT_TRUE(narrow);
  EXPECT_EQ(narrow->family, "Arial");

  // Chrome does not strip " Bold", the bundled fonts' own names find
  // nothing, and neither does fontconfig's generic name.
  for (const auto* name :
       {"Arial Bold", "Liberation Sans", "DejaVu Sans", "Selawik", "Sans",
        "Noto Sans", "Inconsolata", "Segoe UI Variable", "Sitka"}) {
    EXPECT_FALSE(fonts->MatchFamily(name, 400, kNormalFontWidth, false))
        << name;
  }
  EXPECT_FALSE(
      fonts->MatchFamily("HoloLens MDL2 Assets", 400, kNormalFontWidth, false));
  EXPECT_TRUE(
      fonts->MatchFamily("Cascadia Code", 400, kNormalFontWidth, false));
  EXPECT_THAT(fonts->FamilyNames(), Contains("Segoe UI Variable Display"));
  EXPECT_THAT(fonts->FamilyNames(), Not(Contains("Liberation Sans")));

  // A family's names in other languages find it, as its English name does.
  for (const auto& [alias, family] :
       {std::pair{"微软雅黑", "Microsoft YaHei"}, std::pair{"宋体", "SimSun"},
        std::pair{"ＭＳ ゴシック", "MS Gothic"},
        std::pair{"游ゴシック", "Yu Gothic"},
        std::pair{"맑은 고딕", "Malgun Gothic"}}) {
    const auto* face = fonts->MatchFamily(alias, 400, kNormalFontWidth, false);
    ASSERT_TRUE(face) << alias;
    EXPECT_EQ(face->family, family);
  }
  EXPECT_EQ(FullNameOf(fonts->MatchFamily("游ゴシック Light", 400,
                                          kNormalFontWidth, false)),
            "Yu Gothic Light");
  // Blink on Windows replaces two bitmap fonts' names before it looks a
  // family up, but not before local() looks a face up.
  EXPECT_EQ(FamilyOf(fonts->MatchFamily("MS Sans Serif", 400, kNormalFontWidth,
                                        false)),
            "Microsoft Sans Serif");
  EXPECT_EQ(
      FullNameOf(fonts->MatchFamily("ms serif", 700, kNormalFontWidth, false)),
      "Times New Roman Bold");
  EXPECT_FALSE(
      fonts->MatchFamily("MS Serif Bold", 400, kNormalFontWidth, false));
  EXPECT_FALSE(fonts->MatchLocal("MS Serif"));
  // A language pack's names find nothing without the pack.
  EXPECT_FALSE(fonts->MatchFamily("メイリオ", 400, kNormalFontWidth, false));

  const auto windows10 = Fonts(WindowsPersona("10.0.0"));
  EXPECT_TRUE(windows10->MatchFamily("HoloLens MDL2 Assets", 400,
                                     kNormalFontWidth, false));
  EXPECT_FALSE(
      windows10->MatchFamily("Cascadia Code", 400, kNormalFontWidth, false));
  EXPECT_FALSE(windows10->MatchFamily("Segoe Fluent Icons", 400,
                                      kNormalFontWidth, false));
  // Windows 10's Sitka has no semibold faces, which Windows 11's added.
  EXPECT_EQ(FullNameOf(windows10->MatchFamily("Sitka Small", 600,
                                              kNormalFontWidth, false)),
            "Sitka Small Bold");
  EXPECT_FALSE(windows10->MatchLocal("Sitka Small Semibold"));
  EXPECT_EQ(FullNameOf(fonts->MatchFamily("Sitka Small", 600, kNormalFontWidth,
                                          false)),
            "Sitka Small Semibold");
}

TEST_F(SessionFontsTest, MatchesFacesByStyle) {
  const auto fonts = Fonts(WindowsPersona());
  const auto* bold_italic =
      fonts->MatchFamily("Arial", 700, kNormalFontWidth, true);
  ASSERT_TRUE(bold_italic);
  EXPECT_EQ(bold_italic->full_name, "Arial Bold Italic");
  EXPECT_EQ(FileOf(*fonts, *bold_italic), "LiberationSans-BoldItalic.ttf");
  // Impact has one face, which every style finds.
  const auto* impact =
      fonts->MatchFamily("Impact", 700, kNormalFontWidth, true);
  ASSERT_TRUE(impact);
  EXPECT_EQ(impact->full_name, "Impact");

  // A variable stand-in is drawn at the presented face's weight and width.
  const auto* condensed = fonts->MatchFamily("Bahnschrift Light SemiCondensed",
                                             400, kNormalFontWidth, false);
  EXPECT_FALSE(condensed);
  const auto* semi = fonts->MatchFamily("Bahnschrift", 300, 4, false);
  ASSERT_TRUE(semi);
  EXPECT_EQ(semi->full_name, "Bahnschrift Light SemiCondensed");
  EXPECT_EQ(semi->weight_axis, 300);
  EXPECT_EQ(semi->width_axis, 87.5);
  const auto* cascadia =
      fonts->MatchFamily("Cascadia Code", 700, kNormalFontWidth, false);
  ASSERT_TRUE(cascadia);
  EXPECT_EQ(FileOf(*fonts, *cascadia), "CascadiaCode[wght].ttf");
  EXPECT_EQ(cascadia->weight_axis, 700);
  EXPECT_FALSE(cascadia->width_axis);
}

TEST_F(SessionFontsTest, LocalFindsFullAndPostScriptNames) {
  const auto fonts = Fonts(WindowsPersona());
  for (const auto* name : {"ArialMT", "arial", "Arial Bold", "Arial-BoldMT"}) {
    const auto* face = fonts->MatchLocal(name);
    ASSERT_TRUE(face) << name;
    EXPECT_EQ(face->family, "Arial");
  }
  // Yu Gothic's regular face is named "Yu Gothic Regular".
  EXPECT_FALSE(fonts->MatchLocal("Yu Gothic"));
  EXPECT_TRUE(fonts->MatchLocal("Yu Gothic Regular"));
  EXPECT_TRUE(fonts->MatchLocal("Segoe Fluent Icons"));
  EXPECT_FALSE(fonts->MatchLocal("LiberationSans"));
  EXPECT_FALSE(Fonts(WindowsPersona("10.0.0"))->MatchLocal("SegoeFluentIcons"));

  // A full name in another language finds the face, as on Windows.
  for (const auto* name : {"Arial Black Normal", "Arial Black Обычный"}) {
    const auto* face = fonts->MatchLocal(name);
    ASSERT_TRUE(face) << name;
    EXPECT_EQ(face->postscript_name, "Arial-Black");
  }
  // A variable stand-in's face keeps its weight.
  const auto* georgia = fonts->MatchLocal("Georgia Bold");
  ASSERT_TRUE(georgia);
  EXPECT_EQ(FileOf(*fonts, *georgia), "Gelasio[wght].ttf");
  EXPECT_EQ(georgia->weight_axis, 700);
}

TEST_F(SessionFontsTest, PresentsThePersonasPacksAndFamilies) {
  auto persona = WindowsPersona();
  persona.fonts.packs = {"japanese", "korean"};
  persona.fonts.extra_families = {"Century Gothic", "Book Antiqua",
                                  "A Family Of Its Own", "Arial"};
  const auto fonts = Fonts(persona);
  for (const auto* family :
       {"Meiryo", "MS Mincho", "BIZ UDGothic", "Batang", "Gulim",
        "Century Gothic", "Book Antiqua", "A Family Of Its Own"}) {
    const auto* face = fonts->MatchFamily(family, 400, kNormalFontWidth, false);
    ASSERT_TRUE(face) << family;
    EXPECT_EQ(face->family, family);
    // Its regular face is named after the family.
    EXPECT_EQ(fonts->MatchLocal(family), fonts->MatchLocal(face->full_name));
  }
  EXPECT_FALSE(fonts->MatchFamily("Mangal", 400, kNormalFontWidth, false));
  EXPECT_EQ(FileOf(*fonts, fonts->MatchFamily("BIZ UDGothic", 400,
                                              kNormalFontWidth, false)),
            "BIZUDGothic-Regular.ttf");
  // The BIZ UD families have the bundled files' bold faces and names.
  const auto* bold =
      fonts->MatchFamily("BIZ UDGothic", 700, kNormalFontWidth, false);
  ASSERT_TRUE(bold);
  EXPECT_EQ(FileOf(*fonts, *bold), "BIZUDGothic-Bold.ttf");
  for (const auto* name :
       {"BIZ UDGothic Bold", "BIZUDGothic-Bold", "BIZ UDゴシック Bold"}) {
    const auto* face = fonts->MatchLocal(name);
    ASSERT_TRUE(face) << name;
    EXPECT_EQ(face->postscript_name, bold->postscript_name) << name;
    EXPECT_EQ(FileOf(*fonts, *face), "BIZUDGothic-Bold.ttf") << name;
  }
  EXPECT_EQ(FamilyOf(fonts->MatchFamily("BIZ UDゴシック", 400, kNormalFontWidth,
                                        false)),
            "BIZ UDGothic");
  // MS Mincho's PostScript name follows MS Gothic's, which was measured.
  EXPECT_TRUE(fonts->MatchLocal("MS-Mincho"));
  EXPECT_FALSE(fonts->MatchLocal("MSMincho"));
  EXPECT_EQ(
      FamilyOf(fonts->MatchFamily("ＭＳ 明朝", 400, kNormalFontWidth, false)),
      "MS Mincho");
  const auto* meiryo =
      fonts->MatchFamily("Meiryo", 400, kNormalFontWidth, false);
  ASSERT_TRUE(meiryo);
  EXPECT_EQ(FileOf(*fonts, *meiryo), "NotoSansCJK-Regular.ttc");
  EXPECT_EQ(meiryo->ttc_index, 0);
  EXPECT_EQ(
      TtcIndexOf(fonts->MatchFamily("Batang", 400, kNormalFontWidth, false)),
      1);
  // A family Windows has keeps Windows' faces.
  EXPECT_EQ(
      FullNameOf(fonts->MatchFamily("Arial", 700, kNormalFontWidth, false)),
      "Arial Bold");
}

TEST_F(SessionFontsTest, DrawsConsolasAtItsAdvance) {
  const auto fonts = Fonts(WindowsPersona());
  const auto* consolas =
      fonts->MatchFamily("Consolas", 400, kNormalFontWidth, false);
  ASSERT_TRUE(consolas);
  EXPECT_EQ(FileOf(*fonts, *consolas), "BIZUDGothic-Regular.ttf");
  EXPECT_EQ(FileOf(*fonts, fonts->MatchFamily("Consolas", 700, kNormalFontWidth,
                                              false)),
            "BIZUDGothic-Bold.ttf");
  // Consolas' advance is 1126 of 2048 units, BIZ UDGothic's 1024.
  EXPECT_EQ(consolas->scale, 1126.0f / 1024);
  const auto scales = xrio::ParseSessionFontScales(fonts->ScaleSwitchValue());
  // Each name once.
  EXPECT_EQ(base::SplitStringPiece(fonts->ScaleSwitchValue(), ";",
                                   base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL)
                .size(),
            scales.size());
  for (const auto* name : {"consolas", "consolas bold", "consolas-bold"}) {
    ASSERT_TRUE(scales.contains(name)) << name;
    EXPECT_EQ(scales.at(name), consolas->scale);
  }
  EXPECT_FALSE(scales.contains("arial"));
  EXPECT_FALSE(scales.contains("ms gothic"));
  // A name Chrome on Windows strips a weight or width from finds Consolas,
  // and is drawn as wide.
  for (const auto* name : {"Consolas", "Consolas Regular", "CONSOLAS LIGHT",
                           "Consolas Condensed", "Consolas-Bold"}) {
    EXPECT_EQ(xrio::FindSessionFontScale(scales, name), consolas->scale)
        << name;
    EXPECT_TRUE(fonts->MatchFamily(name, 400, kNormalFontWidth, false) ||
                fonts->MatchLocal(name))
        << name;
  }
  for (const auto* name :
       {"Arial", "Arial Regular", "Consolas Bold Italic X", "Regular"}) {
    EXPECT_EQ(xrio::FindSessionFontScale(scales, name), 1) << name;
  }
  EXPECT_EQ(Fonts(WindowsPersona("10.0.0"))->ScaleSwitchValue(),
            fonts->ScaleSwitchValue());
}

TEST_F(SessionFontsTest, SetsChromesDefaultFontsOnWindows) {
  auto persona = WindowsPersona();
  const auto fonts = Fonts(persona);
  blink::web_pref::WebPreferences preferences;
  preferences.sans_serif_font_family_map["Zyyy"] = u"DejaVu Sans";
  preferences.fixed_font_family_map["Thai"] = u"DejaVu Sans Mono";
  preferences.minimum_font_size = 3;
  fonts->ApplyWebPreferences(preferences);
  EXPECT_EQ(preferences.standard_font_family_map["Zyyy"], u"Times New Roman");
  EXPECT_EQ(preferences.serif_font_family_map["Zyyy"], u"Times New Roman");
  EXPECT_EQ(preferences.sans_serif_font_family_map["Zyyy"], u"Arial");
  EXPECT_EQ(preferences.fixed_font_family_map["Zyyy"], u"Consolas");
  EXPECT_EQ(preferences.cursive_font_family_map["Zyyy"], u"Comic Sans MS");
  EXPECT_EQ(preferences.fantasy_font_family_map["Zyyy"], u"Impact");
  EXPECT_EQ(preferences.math_font_family_map["Zyyy"], u"Cambria Math");
  EXPECT_FALSE(preferences.fixed_font_family_map.contains("Thai"));
  // The first of a list installed, else its first.
  EXPECT_EQ(preferences.sans_serif_font_family_map["Jpan"], u"Yu Gothic");
  EXPECT_EQ(preferences.serif_font_family_map["Jpan"], u"Noto Serif JP");
  EXPECT_EQ(preferences.sans_serif_font_family_map["Hang"], u"Malgun Gothic");
  EXPECT_EQ(preferences.fixed_font_family_map["Hans"], u"NSimsun");
  EXPECT_EQ(preferences.sans_serif_font_family_map["Arab"], u"Segoe UI");
  EXPECT_EQ(preferences.standard_font_family_map["Aran"], u"Segoe UI");
  EXPECT_EQ(preferences.serif_font_family_map["Aran"], u"Segoe UI");
  EXPECT_EQ(preferences.sans_serif_font_family_map["Aran"], u"Segoe UI");
  EXPECT_FALSE(preferences.fixed_font_family_map.contains("Aran"));
  EXPECT_EQ(preferences.minimum_font_size, 0);
  EXPECT_EQ(preferences.minimum_logical_font_size, 6);

  persona.fonts.packs = {"japanese"};
  blink::web_pref::WebPreferences japanese_pack;
  Fonts(persona)->ApplyWebPreferences(japanese_pack);
  EXPECT_EQ(japanese_pack.sans_serif_font_family_map["Jpan"], u"Meiryo");
  EXPECT_EQ(japanese_pack.serif_font_family_map["Jpan"], u"Yu Mincho");
  EXPECT_EQ(japanese_pack.fixed_font_family_map["Jpan"], u"BIZ UDGothic");

  auto arabic = persona;
  arabic.fonts.packs = {"arabic"};
  blink::web_pref::WebPreferences arabic_pack;
  Fonts(arabic)->ApplyWebPreferences(arabic_pack);
  EXPECT_EQ(arabic_pack.sans_serif_font_family_map["Aran"], u"Aldhabi");

  // A Japanese browser sets its own script's fonts as every script's, leaves
  // Japanese unset, and keeps text at 10 pixels or more.
  blink::web_pref::WebPreferences japanese_browser;
  Fonts(persona, "ja")->ApplyWebPreferences(japanese_browser);
  EXPECT_EQ(japanese_browser.standard_font_family_map["Zyyy"], u"Meiryo");
  EXPECT_EQ(japanese_browser.serif_font_family_map["Zyyy"], u"Yu Mincho");
  EXPECT_FALSE(japanese_browser.sans_serif_font_family_map.contains("Jpan"));
  EXPECT_EQ(japanese_browser.cursive_font_family_map["Zyyy"], u"Comic Sans MS");
  EXPECT_EQ(japanese_browser.minimum_font_size, 10);
  EXPECT_EQ(japanese_browser.minimum_logical_font_size, 10);

  // A Russian or Greek browser leaves its own script unset too, so that text
  // takes every script's fonts, Consolas for monospace, where an English
  // browser gives it Courier New.
  EXPECT_EQ(preferences.fixed_font_family_map["Cyrl"], u"Courier New");
  EXPECT_EQ(preferences.fixed_font_family_map["Grek"], u"Courier New");
  blink::web_pref::WebPreferences russian_browser;
  Fonts(persona, "ru")->ApplyWebPreferences(russian_browser);
  EXPECT_FALSE(russian_browser.fixed_font_family_map.contains("Cyrl"));
  EXPECT_EQ(russian_browser.fixed_font_family_map["Zyyy"], u"Consolas");
  EXPECT_EQ(russian_browser.fixed_font_family_map["Grek"], u"Courier New");
  blink::web_pref::WebPreferences greek_browser;
  Fonts(persona, "el")->ApplyWebPreferences(greek_browser);
  EXPECT_FALSE(greek_browser.fixed_font_family_map.contains("Grek"));
  EXPECT_EQ(greek_browser.fixed_font_family_map["Cyrl"], u"Courier New");

  blink::web_pref::WebPreferences mac;
  mac.sans_serif_font_family_map["Zyyy"] = u"Helvetica";
  xrio::Persona mac_persona;
  mac_persona.operating_system.name = "macos";
  Fonts(mac_persona)->ApplyWebPreferences(mac);
  EXPECT_EQ(mac.sans_serif_font_family_map["Zyyy"], u"Helvetica");
}

TEST_F(SessionFontsTest, PresentsTheSystemFontAndNaturalAdvances) {
  blink::RendererPreferences preferences;
  preferences.system_font_family_name = "DejaVu Sans";
  Fonts(WindowsPersona())->ApplyRendererPreferences(preferences);
  EXPECT_EQ(preferences.system_font_family_name, "Segoe UI");
  EXPECT_TRUE(preferences.use_subpixel_positioning);
  EXPECT_EQ(preferences.hinting, gfx::FontRenderParams::HINTING_NONE);

  Fonts(WindowsPersona(), "ja")->ApplyRendererPreferences(preferences);
  EXPECT_EQ(preferences.system_font_family_name, "Yu Gothic UI");

  xrio::Persona mac;
  mac.operating_system.name = "macos";
  Fonts(mac)->ApplyRendererPreferences(preferences);
  EXPECT_EQ(preferences.system_font_family_name, "");
}

TEST_F(SessionFontsTest, OtherSystemsFindOnlyThePersonasFamilies) {
  xrio::Persona persona;
  persona.operating_system.name = "macos";
  persona.fonts.extra_families = {"Bookman Old Style"};
  const auto fonts = Fonts(persona);
  EXPECT_TRUE(
      fonts->MatchFamily("Bookman Old Style", 400, kNormalFontWidth, false));
  EXPECT_TRUE(fonts->MatchLocal("Bookman Old Style"));
  for (const auto* name : {"Arial", "Segoe UI", "Helvetica Neue", "Menlo",
                           "Liberation Sans", "DejaVu Sans"}) {
    EXPECT_FALSE(fonts->MatchFamily(name, 400, kNormalFontWidth, false))
        << name;
  }
  const auto face = fonts->Default(700, kNormalFontWidth, false);
  EXPECT_EQ(face.family, "");
  EXPECT_EQ(FileOf(*fonts, face), "NotoSans[wdth,wght].ttf");
  EXPECT_EQ(face.weight_axis, 700);
  EXPECT_EQ(
      Fonts(WindowsPersona())->Default(400, kNormalFontWidth, false).family,
      "Segoe UI");
}

// As queryLocalFonts() lists a device's faces on Windows 11 26H2: the 252
// Chrome listed there, by their names, sorted by PostScript name, and the
// Persona's other families.
TEST_F(SessionFontsTest, ListsTheSessionsFacesForLocalFontAccess) {
  auto persona = WindowsPersona();
  persona.fonts.packs = {"japanese"};
  const base::ReadOnlySharedMemoryRegion region = Fonts(persona)->FaceTable();
  const base::ReadOnlySharedMemoryMapping mapping = region.Map();
  ASSERT_TRUE(mapping.IsValid());
  blink::FontEnumerationTable table;
  ASSERT_TRUE(
      table.ParseFromArray(mapping.memory(), static_cast<int>(mapping.size())));
  std::vector<std::string> names;
  for (const auto& face : table.fonts()) {
    names.push_back(face.postscript_name());
  }
  EXPECT_TRUE(std::ranges::is_sorted(names));
  EXPECT_EQ(std::ranges::adjacent_find(names), names.end());
  // The Japanese pack's 15 families, two of them with a bold face.
  EXPECT_EQ(table.fonts_size(), 252 + 17);
  const auto find = [&](std::string_view postscript_name) {
    return std::ranges::find_if(table.fonts(), [&](const auto& face) {
      return face.postscript_name() == postscript_name;
    });
  };
  const auto arial = find("Arial-BoldItalicMT");
  ASSERT_NE(arial, table.fonts().end());
  EXPECT_EQ(arial->family(), "Arial");
  EXPECT_EQ(arial->style(), "Bold Italic");
  EXPECT_EQ(arial->full_name(), "Arial Bold Italic");
  const auto meiryo = find("Meiryo");
  ASSERT_NE(meiryo, table.fonts().end());
  EXPECT_EQ(meiryo->style(), "Regular");
  EXPECT_EQ(find("LiberationSans"), table.fonts().end());
}

TEST_F(SessionFontsTest, FallsBackAsChromeOnWindowsDoes) {
  const auto fonts = Fonts(WindowsPersona());
  const auto thai = fonts->FallbackFaces(0x0E01, "th");
  ASSERT_GE(thai.size(), 2u);
  // Tahoma, then Leelawadee UI, as Chrome tries them, then the bundled
  // fonts, Thai's among them.
  EXPECT_EQ(thai[0]->family, "Tahoma");
  EXPECT_EQ(thai[1]->family, "Leelawadee UI");
  EXPECT_TRUE(std::ranges::any_of(thai, [&](const auto* face) {
    return FileOf(*fonts, *face) == "NotoSansThai[wdth,wght].ttf";
  }));
  // Han characters are written as their language writes them, found as
  // Blink finds it: Japanese and Korean by their language, else by the
  // first subtag that names a writing.
  const auto han = [&](std::string_view locale) {
    for (const auto* face : fonts->FallbackFaces(0x6F22, locale)) {
      if (FileOf(*fonts, *face) == "NotoSansCJK-Regular.ttc") {
        return face->ttc_index;
      }
    }
    return -1;
  };
  EXPECT_EQ(han("ja"), 0);
  EXPECT_EQ(han("ko-KR"), 1);
  EXPECT_EQ(han("zh-CN"), 2);
  EXPECT_EQ(han("zh-TW"), 3);
  EXPECT_EQ(han("zh-HK"), 3);
  EXPECT_EQ(han("zh-Hans-HK"), 2);
  EXPECT_EQ(han("zh-Hant"), 3);
  EXPECT_EQ(han("en-JP"), 0);
  EXPECT_EQ(han("en"), 2);
  EXPECT_EQ(han(""), 2);
}

TEST_F(SessionFontsTest, FallsBackToNastaliqForUrduAsChromeOnWindowsDoes) {
  auto persona = WindowsPersona();
  persona.fonts.packs = {"arabic"};
  const auto fonts = Fonts(persona);
  const auto first = [&](uint32_t character, std::string_view locale) {
    const auto faces = fonts->FallbackFaces(character, locale);
    return faces.empty() ? std::string() : faces.front()->family;
  };
  // Arabic text in Urdu or Kashmiri, by the page's language or the name
  // Blink gives its font manager, tries the Nastaliq families first.
  EXPECT_EQ(first(0x0628, "ur"), "Aldhabi");
  EXPECT_EQ(first(0x0628, "ur-PK"), "Aldhabi");
  EXPECT_EQ(first(0x0628, "ks"), "Aldhabi");
  EXPECT_EQ(first(0x0628, "und-Aran"), "Aldhabi");
  EXPECT_EQ(first(0x0628, "ar-Aran"), "Aldhabi");
  // A script subtag that names another writing wins over the language.
  EXPECT_EQ(first(0x0628, "ur-Arab"), "Tahoma");
  EXPECT_EQ(first(0x0628, "ar"), "Tahoma");
  EXPECT_EQ(first(0x0628, ""), "Tahoma");
  // A character of no script in an Arabic block takes the block's script.
  EXPECT_EQ(first(0x060C, "ar"), "Tahoma");
  EXPECT_EQ(first(0x060C, "ur"), "Aldhabi");
  EXPECT_EQ(first(0xFD3E, "ar"), "Tahoma");
  // Other scripts are unchanged in Urdu.
  EXPECT_EQ(first(0x0E01, "ur"), "Tahoma");
  // Without the pack, the list goes on to Windows' own families.
  const auto without_pack = Fonts(WindowsPersona());
  EXPECT_EQ(without_pack->FallbackFaces(0x0628, "ur").front()->family,
            "Tahoma");
}

// The bundled files, as build.sh installs them beside the test binary.
class SessionFontServiceTest : public testing::Test {
 protected:
  font_data_service::mojom::TypefaceStylePtr Style(int weight,
                                                   bool italic = false) {
    return font_data_service::mojom::TypefaceStyle::New(
        weight, kNormalFontWidth,
        italic ? font_data_service::mojom::TypefaceSlant::kItalic
               : font_data_service::mojom::TypefaceSlant::kRoman);
  }

  int64_t SizeOf(std::string_view file) {
    return base::GetFileSize(SessionFonts::Directory().AppendASCII(file))
        .value_or(-1);
  }

  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionFontServiceTest, BundlesEveryFaceTheTablesName) {
  const sk_sp<SkFontMgr> manager = skia::DefaultFontMgr();
  for (const auto& face : xrio::StandInFaces()) {
    const auto path = SessionFonts::Directory().AppendASCII(face.file);
    const sk_sp<SkTypeface> typeface =
        manager->makeFromFile(path.value().c_str(), face.ttc_index);
    ASSERT_TRUE(typeface) << path;
    const auto italic =
        typeface->fontStyle().slant() != SkFontStyle::kUpright_Slant;
    EXPECT_EQ(italic, face.italic) << path;
    // Selawik's semilight file gives its weight as 300, light's; the table
    // gives it Segoe UI Semilight's, 350, which pages ask for.
    if (face.min_weight == face.max_weight && face.file != "selawksl.ttf") {
      EXPECT_EQ(typeface->fontStyle().weight(), face.min_weight) << path;
    }
  }
}

TEST_F(SessionFontServiceTest, ServesTheSessionsFontsOnly) {
  auto persona = WindowsPersona();
  persona.fonts.packs = {"japanese"};
  mojo::Remote<font_data_service::mojom::FontDataService> service;
  xrio::BindSessionFontDataService(Fonts(persona),
                                   service.BindNewPipeAndPassReceiver());

  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResponsePtr>
      arial;
  service->MatchFamilyName("Arial", Style(400), arial.GetCallback());
  ASSERT_TRUE(arial.Get()->is_result());
  const auto& result = arial.Get()->get_result();
  ASSERT_TRUE(result->typeface_data->is_font_file());
  EXPECT_EQ(result->typeface_data->get_font_file()->file_handle.GetLength(),
            SizeOf("LiberationSans-Regular.ttf"));
  EXPECT_FALSE(result->variation_position);

  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResponsePtr>
      cascadia;
  service->MatchFamilyName("Cascadia Code", Style(700), cascadia.GetCallback());
  ASSERT_TRUE(cascadia.Get()->is_result());
  const auto& bold = cascadia.Get()->get_result();
  ASSERT_TRUE(bold->variation_position);
  ASSERT_EQ(bold->variation_position->coordinates.size(), 1u);
  EXPECT_EQ(bold->variation_position->coordinates[0]->value, 700);

  for (const auto* host : {"DejaVu Sans", "Liberation Sans", "Sans"}) {
    base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResponsePtr>
        missing;
    service->MatchFamilyName(host, Style(400), missing.GetCallback());
    ASSERT_TRUE(missing.Get()->is_failure()) << host;
    EXPECT_EQ(missing.Get()->get_failure(),
              font_data_service::mojom::MatchFamilyNameFailure::kNoSuchFamily)
        << host;
  }

  // Chrome's service says nothing of other styles for an empty name.
  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResponsePtr>
      unnamed;
  service->MatchFamilyName("", Style(400), unnamed.GetCallback());
  ASSERT_TRUE(unnamed.Get()->is_failure());
  EXPECT_EQ(unnamed.Get()->get_failure(),
            font_data_service::mojom::MatchFamilyNameFailure::kNoMatch);

  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResultPtr>
      local;
  service->MatchLocalFont("Arial-BoldMT", local.GetCallback());
  ASSERT_TRUE(local.Get());
  EXPECT_EQ(
      local.Get()->typeface_data->get_font_file()->file_handle.GetLength(),
      SizeOf("LiberationSans-Bold.ttf"));

  // A local() face drawn by a variable stand-in comes at its weight.
  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResultPtr>
      georgia;
  service->MatchLocalFont("Georgia Bold", georgia.GetCallback());
  ASSERT_TRUE(georgia.Get() && georgia.Get()->variation_position);
  ASSERT_EQ(georgia.Get()->variation_position->coordinates.size(), 1u);
  EXPECT_EQ(georgia.Get()->variation_position->coordinates[0]->axis,
            SkSetFourByteTag('w', 'g', 'h', 't'));
  EXPECT_EQ(georgia.Get()->variation_position->coordinates[0]->value, 700);

  // No family is Segoe UI, DirectWrite's default.
  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResultPtr>
      fallback;
  service->LegacyMakeTypeface(std::nullopt, Style(400), fallback.GetCallback());
  ASSERT_TRUE(fallback.Get());
  EXPECT_EQ(
      fallback.Get()->typeface_data->get_font_file()->file_handle.GetLength(),
      SizeOf("selawk.ttf"));

  base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResultPtr>
      kana;
  service->MatchFamilyNameCharacter("Arial", Style(400), {"ja"}, 0x3042,
                                    kana.GetCallback());
  ASSERT_TRUE(kana.Get());
  EXPECT_EQ(kana.Get()->typeface_data->get_font_file()->file_handle.GetLength(),
            SizeOf("NotoSansCJK-Regular.ttc"));
  EXPECT_EQ(kana.Get()->ttc_index, 0);

  base::test::TestFuture<const std::vector<std::string>&> names;
  service->GetAllFamilyNames(names.GetCallback());
  EXPECT_THAT(names.Get(), Contains("Meiryo"));
  EXPECT_THAT(names.Get(), Not(Contains("Noto Sans CJK JP")));
}

TEST_F(SessionFontServiceTest, AnswersFallbackLocalAndRenderStyle) {
  scoped_refptr<const SessionFonts> fonts = Fonts(WindowsPersona());
  mojo::Remote<font_service::mojom::FontService> service;
  xrio::BindSessionFontService(fonts, service.BindNewPipeAndPassReceiver());

  base::test::TestFuture<font_service::mojom::FontIdentityPtr> bold;
  service->MatchFontByPostscriptNameOrFullFontName("Arial Bold",
                                                   bold.GetCallback());
  ASSERT_TRUE(bold.Get());
  EXPECT_EQ(bold.Get()->filepath.BaseName().value(), "LiberationSans-Bold.ttf");
  base::test::TestFuture<base::File> stream;
  service->OpenStream(bold.Get()->id, stream.GetCallback());
  EXPECT_EQ(stream.Get().GetLength(), SizeOf("LiberationSans-Bold.ttf"));

  base::test::TestFuture<font_service::mojom::FontIdentityPtr,
                         const std::string&, bool, bool>
      thai;
  service->FallbackFontForCharacter(0x0E01, "th", thai.GetCallback());
  ASSERT_TRUE(thai.Get<0>());
  // Tahoma's and Leelawadee UI's stand-in has no Thai, so the bundled Thai
  // font draws it.
  EXPECT_EQ(thai.Get<0>()->filepath.BaseName().value(),
            "NotoSansThai[wdth,wght].ttf");
  EXPECT_EQ(thai.Get<1>(), "");

  base::test::TestFuture<font_service::mojom::FontRenderStylePtr> style;
  service->FontRenderStyleForStrike("Arial", 16, false, false, 1,
                                    style.GetCallback());
  ASSERT_TRUE(style.Get());
  EXPECT_EQ(style.Get()->use_subpixel_positioning,
            font_service::mojom::RenderStyleSwitch::ON);
  EXPECT_EQ(style.Get()->use_hinting,
            font_service::mojom::RenderStyleSwitch::OFF);

  // The service keeps the Session's fonts while its renderer is connected,
  // even once the Session's own reference has gone.
  fonts.reset();
  base::test::TestFuture<font_service::mojom::FontIdentityPtr> after;
  service->MatchFontByPostscriptNameOrFullFontName("ArialMT",
                                                   after.GetCallback());
  EXPECT_TRUE(after.Get());
  service.reset();
  task_environment_.RunUntilIdle();
}

// The descriptors this process holds open.
size_t OpenFiles() {
  base::ScopedAllowBlockingForTesting allow_blocking;
  size_t count = 0;
  base::FileEnumerator files(base::FilePath("/proc/self/fd"), false,
                             base::FileEnumerator::FILES |
                                 base::FileEnumerator::DIRECTORIES |
                                 base::FileEnumerator::SHOW_SYM_LINKS);
  for (auto path = files.Next(); !path.empty(); path = files.Next()) {
    ++count;
  }
  return count;
}

// A Session's renderer finds local() faces through the font data service,
// at a variable stand-in's position, and maps each bundled file once however
// many faces it finds in it, so that a page that loads a thousand faces does
// not run the renderer out of descriptors.
TEST_F(SessionFontServiceTest, RendererFindsLocalFacesThroughTheService) {
  scoped_refptr<const SessionFonts> fonts = Fonts(WindowsPersona());
  const scoped_refptr<base::SequencedTaskRunner> service_runner =
      base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock()});
  const auto bind = [&](mojo::GenericPendingReceiver receiver) {
    service_runner->PostTask(
        FROM_HERE,
        base::BindOnce(
            &xrio::BindSessionFontDataService, fonts,
            receiver.As<font_data_service::mojom::FontDataService>()));
  };
  // Other processes find local() faces as Chrome does.
  EXPECT_FALSE(xrio::MatchSessionLocalFace("Arial Bold", bind));

  base::test::ScopedCommandLine command_line;
  command_line.GetProcessCommandLine()->AppendSwitchASCII(
      switches::kProcessType, switches::kRendererProcess);
  command_line.GetProcessCommandLine()->AppendSwitch(xrio::kSessionFontsSwitch);
  mojo::ScopedAllowSyncCallForTesting allow_sync_calls;
  base::ScopedAllowBaseSyncPrimitivesForTesting allow_waits;
  const auto find = [&](std::string_view name) {
    return xrio::MatchSessionLocalFace(name, bind).value_or(nullptr);
  };

  const sk_sp<SkTypeface> georgia = find("Georgia Bold");
  ASSERT_TRUE(georgia);
  SkFontArguments::VariationPosition::Coordinate position[2];
  ASSERT_EQ(georgia->getVariationDesignPosition(position), 1);
  EXPECT_EQ(position[0].value, 700);
  EXPECT_FALSE(find("Liberation Sans"));

  const size_t open_files = OpenFiles();
  std::vector<sk_sp<SkTypeface>> faces;
  for (int i = 0; i < 2000; ++i) {
    faces.push_back(find(i % 2 ? "Arial-BoldMT" : "Georgia Bold"));
    ASSERT_TRUE(faces.back()) << i;
  }
  // Arial Bold's file is mapped once more, Georgia's not again; the rest is
  // room for the test's own threads.
  EXPECT_LE(OpenFiles(), open_files + 10);
}

TEST_F(SessionFontServiceTest, RegistersOnlyForSessions) {
  TestBrowserContext regular;
  service_manager::BinderRegistry registry;
  xrio::AddSessionFontServices(regular, registry);
  EXPECT_FALSE(registry.CanBindInterface(
      font_data_service::mojom::FontDataService::Name_));
  EXPECT_FALSE(
      registry.CanBindInterface(font_service::mojom::FontService::Name_));

  // A Session without a Persona finds the machine's fonts, as Chrome does.
  TestBrowserContext machine;
  xrio::SessionSettings::Attach(machine,
                                std::make_unique<xrio::SessionSettings>(
                                    std::nullopt, std::nullopt, std::nullopt));
  xrio::AddSessionFontServices(machine, registry);
  EXPECT_FALSE(registry.CanBindInterface(
      font_data_service::mojom::FontDataService::Name_));
  EXPECT_FALSE(
      registry.CanBindInterface(font_service::mojom::FontService::Name_));

  TestBrowserContext session;
  xrio::SessionSettings::Attach(
      session, std::make_unique<xrio::SessionSettings>(
                   xrio::AdmittedPersona{WindowsPersona(),
                                         xrio::SessionWindowGeometry()},
                   std::nullopt, std::nullopt));
  xrio::AddSessionFontServices(session, registry);
  EXPECT_TRUE(registry.CanBindInterface(
      font_data_service::mojom::FontDataService::Name_));
  EXPECT_TRUE(
      registry.CanBindInterface(font_service::mojom::FontService::Name_));
}

}  // namespace
}  // namespace content

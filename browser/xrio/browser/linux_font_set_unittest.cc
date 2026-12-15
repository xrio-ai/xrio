// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, which build.sh gives the bundled fonts.
#include "xrio/browser/linux_font_set.h"

#include <algorithm>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/base_paths.h"
#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/string_split.h"
#include "base/test/scoped_command_line.h"
#include "base/test/scoped_path_override.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "components/services/font/public/mojom/font_service.mojom.h"
#include "components/services/font_data/public/mojom/font_data_service.mojom.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/font_access/font_enumeration_table.pb.h"
#include "third_party/skia/include/core/SkFontStyle.h"
#include "third_party/skia/include/ports/SkFontConfigInterface.h"
#include "ui/gfx/font_render_params.h"
#include "ui/gfx/switches.h"
#include "xrio/browser/linux_font_service.h"
#include "xrio/browser/linux_fonts.h"
#include "xrio/browser/session_fonts.h"

namespace xrio {
namespace {

// A bundled set's real path, below which its faces are.
base::FilePath SetDirectory(std::string_view name) {
  return base::MakeAbsoluteFilePath(
      SessionFonts::Directory().AppendASCII(name));
}

base::FilePath Ubuntu2604() {
  return SetDirectory("ubuntu-26.04");
}

// A file of the set, by its path below the distribution's /usr/share/fonts.
base::FilePath FontFile(std::string_view path) {
  return Ubuntu2604().AppendASCII("usr/share/fonts").AppendASCII(path);
}

int CountEntries(const base::FilePath& root) {
  int count = 0;
  base::FileEnumerator entries(
      root, true,
      base::FileEnumerator::FILES | base::FileEnumerator::DIRECTORIES);
  for (auto entry = entries.Next(); !entry.empty(); entry = entries.Next()) {
    ++count;
  }
  return count;
}

// What Skia's interface over a set matches a family to, as Chrome on Linux
// asks it: the file, the face's index and the family's name.
struct Match {
  base::FilePath file;
  int ttc_index = 0;
  std::string family;
  bool operator==(const Match&) const = default;
};
std::optional<Match> MatchInSet(LinuxFontSet& set,
                                std::string_view family,
                                SkFontStyle style = SkFontStyle()) {
  SkFontConfigInterface::FontIdentity identity;
  SkString name;
  SkFontStyle matched_style;
  if (!set.CreateInterface()->matchFamilyName(std::string(family).c_str(),
                                              style, &identity, &name,
                                              &matched_style)) {
    return std::nullopt;
  }
  return Match{base::FilePath(identity.fString.c_str()), identity.fTTCIndex,
               name.c_str()};
}

class LinuxFontSetTest : public testing::Test {
 protected:
  void SetUp() override {
    set_ = LinuxFontSet::Load(Ubuntu2604());
    ASSERT_TRUE(set_);
  }

  std::optional<Match> MatchFamily(const char* family,
                                   SkFontStyle style = SkFontStyle()) {
    return MatchInSet(*set_, family, style);
  }

  scoped_refptr<LinuxFontSet> set_;
};

// The families fontconfig chose on the Ubuntu 26.04 laptop, in its desktop
// session (fc-match, 2026-10-18), which Chrome there accepts: the generic
// families, and Microsoft's three that Liberation is metric-compatible with.
TEST_F(LinuxFontSetTest, MatchesFamiliesAsFontconfigDoesOnUbuntu) {
  EXPECT_EQ(
      MatchFamily("sans-serif"),
      (Match{FontFile("truetype/noto/NotoSans-Regular.ttf"), 0, "Noto Sans"}));
  EXPECT_EQ(MatchFamily("serif"),
            (Match{FontFile("truetype/noto/NotoSerif-Regular.ttf"), 0,
                   "Noto Serif"}));
  EXPECT_EQ(MatchFamily("monospace"),
            (Match{FontFile("truetype/dejavu/DejaVuSansMono.ttf"), 0,
                   "DejaVu Sans Mono"}));
  EXPECT_EQ(MatchFamily("Arial"),
            (Match{FontFile("truetype/liberation/LiberationSans-Regular.ttf"),
                   0, "Liberation Sans"}));
  EXPECT_EQ(MatchFamily("Times New Roman"),
            (Match{FontFile("truetype/liberation/LiberationSerif-Regular.ttf"),
                   0, "Liberation Serif"}));
  EXPECT_EQ(MatchFamily("Courier New"),
            (Match{FontFile("truetype/liberation/LiberationMono-Regular.ttf"),
                   0, "Liberation Mono"}));
  EXPECT_EQ(MatchFamily("Noto Sans CJK SC"),
            (Match{FontFile("opentype/noto/NotoSansCJK-Regular.ttc"), 2,
                   "Noto Sans CJK SC"}));
  EXPECT_EQ(
      MatchFamily("sans-serif", SkFontStyle::Bold()),
      (Match{FontFile("truetype/noto/NotoSans-Bold.ttf"), 0, "Noto Sans"}));
  const auto ubuntu_sans = MatchFamily("Ubuntu Sans");
  ASSERT_TRUE(ubuntu_sans);
  EXPECT_EQ(ubuntu_sans->file,
            FontFile("truetype/ubuntu/UbuntuSans[wdth,wght].ttf"));
  // fontconfig gives these a family of another design, which Chrome refuses.
  EXPECT_FALSE(MatchFamily("Comic Sans MS"));
  EXPECT_FALSE(MatchFamily("Impact"));
  EXPECT_FALSE(MatchFamily("Segoe UI"));
}

// Han characters fall back to the Japanese Noto Sans CJK, unless the text is
// Chinese, as fontconfig chose on the laptop.
TEST_F(LinuxFontSetTest, FallsBackToTheCjkFaceOfTheTextsLanguage) {
  const base::FilePath cjk = FontFile("opentype/noto/NotoSansCJK-Regular.ttc");
  for (const char* locale : {"", "en-us", "ja"}) {
    const auto face = set_->FallbackFor(0x4e2d, locale);
    ASSERT_TRUE(face) << locale;
    EXPECT_EQ(face->path, cjk) << locale;
    EXPECT_EQ(face->family, "Noto Sans CJK JP") << locale;
  }
  const auto chinese = set_->FallbackFor(0x4e2d, "zh-cn");
  ASSERT_TRUE(chinese);
  EXPECT_EQ(chinese->path, cjk);
  EXPECT_EQ(chinese->ttc_index, 2);
  EXPECT_EQ(chinese->family, "Noto Sans CJK SC");
  // A character no font has.
  EXPECT_FALSE(set_->FallbackFor(0x10fffd, "en-us"));
}

TEST_F(LinuxFontSetTest, FindsLocalFacesByPostScriptAndFullName) {
  const auto by_postscript = set_->MatchLocal("LiberationSans");
  ASSERT_TRUE(by_postscript);
  EXPECT_EQ(by_postscript->path,
            FontFile("truetype/liberation/LiberationSans-Regular.ttf"));
  const auto by_full_name = set_->MatchLocal("Noto Sans Regular");
  ASSERT_TRUE(by_full_name);
  EXPECT_EQ(by_full_name->path, FontFile("truetype/noto/NotoSans-Regular.ttf"));
  EXPECT_FALSE(set_->MatchLocal("Arial"));
}

// Under --disable-font-subpixel-positioning, gfx::GetFontRenderParams leaves
// subpixel positioning and hinting as the desktop's settings give them at
// any scale: positioning on, FontRenderParams' default, which GTK's settings
// leave, and slight hinting. Renderers' preferences take the same.
TEST_F(LinuxFontSetTest, LeavesSubpixelPositionsToTheDesktopUnderTheSwitch) {
  base::test::ScopedCommandLine command_line;
  command_line.GetProcessCommandLine()->AppendSwitch(
      switches::kDisableFontSubpixelPositioning);
  for (const float scale : {1.0f, 1.25f}) {
    gfx::FontRenderParamsQuery query;
    query.device_scale_factor = scale;
    const gfx::FontRenderParams settings =
        LinuxRendererTextSettings("ubuntu-26.04", scale);
    EXPECT_EQ(
        set_->RenderParams(query, LinuxDesktopTextSettings("ubuntu-26.04")),
        settings)
        << scale;
    EXPECT_TRUE(settings.subpixel_positioning) << scale;
    EXPECT_EQ(settings.hinting, gfx::FontRenderParams::HINTING_SLIGHT) << scale;
  }
}

// Chrome on Linux names system-ui by the desktop's interface family when
// fontconfig matches it: one of the set's, a generic family, or a family
// Liberation is metric-compatible with; by "sans" otherwise.
TEST_F(LinuxFontSetTest, MatchesTheFamiliesChromeNamesSystemUiBy) {
  for (const char* family :
       {"Ubuntu Sans", "Noto Sans", "DejaVu Sans", "sans", "Arial"}) {
    EXPECT_TRUE(set_->MatchesFamily(family)) << family;
  }
  for (const char* family : {"Cantarell", "Segoe UI"}) {
    EXPECT_FALSE(set_->MatchesFamily(family)) << family;
  }
}

// The Local Font Access API lists each face once, by PostScript name, in
// byte order, with its family, style and full name.
TEST_F(LinuxFontSetTest, ListsEachFaceOnceForLocalFontAccess) {
  base::ReadOnlySharedMemoryRegion region = set_->FaceTable();
  ASSERT_TRUE(region.IsValid());
  const base::ReadOnlySharedMemoryMapping mapping = region.Map();
  blink::FontEnumerationTable table;
  ASSERT_TRUE(
      table.ParseFromArray(mapping.memory(), static_cast<int>(mapping.size())));
  ASSERT_GT(table.fonts_size(), 0);
  for (int i = 1; i < table.fonts_size(); ++i) {
    EXPECT_LT(table.fonts(i - 1).postscript_name(),
              table.fonts(i).postscript_name());
  }
  const auto noto_sans =
      std::ranges::find(table.fonts(), std::string("NotoSans-Regular"),
                        &blink::FontEnumerationTable_FontData::postscript_name);
  ASSERT_NE(noto_sans, table.fonts().end());
  EXPECT_EQ(noto_sans->family(), "Noto Sans");
  EXPECT_EQ(noto_sans->style(), "Regular");
  EXPECT_EQ(noto_sans->full_name(), "Noto Sans Regular");
}

class LinuxFontServiceTest : public testing::Test {
 protected:
  mojo::Remote<font_service::mojom::FontService> Connect() {
    mojo::Remote<font_service::mojom::FontService> service;
    BindLinuxFontService("ubuntu-26.04",
                         LinuxDesktopTextSettings("ubuntu-26.04"),
                         service.BindNewPipeAndPassReceiver());
    return service;
  }

  base::test::TaskEnvironment task_environment_;
};

// A renderer may look a face up on one connection and open its file on
// another, as Chrome's one font service gives every connection the same ids.
TEST_F(LinuxFontServiceTest, OpensAFileByItsIdOnAnyConnection) {
  mojo::Remote<font_service::mojom::FontService> lookup = Connect();
  mojo::Remote<font_service::mojom::FontService> stream = Connect();
  base::test::TestFuture<font_service::mojom::FontIdentityPtr,
                         const std::string&, bool, bool>
      han;
  lookup->FallbackFontForCharacter(0x4e2d, "ja", han.GetCallback());
  ASSERT_TRUE(han.Get<0>());
  const base::FilePath cjk = FontFile("opentype/noto/NotoSansCJK-Regular.ttc");
  EXPECT_EQ(han.Get<0>()->filepath, cjk);
  EXPECT_EQ(han.Get<1>(), "Noto Sans CJK JP");
  base::test::TestFuture<base::File> file;
  stream->OpenStream(han.Get<0>()->id, file.GetCallback());
  EXPECT_EQ(file.Get().GetLength(), base::GetFileSize(cjk).value_or(-1));
}

TEST_F(LinuxFontServiceTest, AnswersLocalAndRenderStyleFromTheSet) {
  mojo::Remote<font_service::mojom::FontService> service = Connect();
  base::test::TestFuture<font_service::mojom::FontIdentityPtr> local;
  service->MatchFontByPostscriptNameOrFullFontName("LiberationSans",
                                                   local.GetCallback());
  ASSERT_TRUE(local.Get());
  EXPECT_EQ(local.Get()->filepath,
            FontFile("truetype/liberation/LiberationSans-Regular.ttf"));
  // Slight hinting and subpixel antialiasing at a scale of 1; above it,
  // subpixel positions and no hinting.
  base::test::TestFuture<font_service::mojom::FontRenderStylePtr> at_one;
  service->FontRenderStyleForStrike("Noto Sans", 16, false, false, 1,
                                    at_one.GetCallback());
  ASSERT_TRUE(at_one.Get());
  EXPECT_EQ(at_one.Get()->use_hinting,
            font_service::mojom::RenderStyleSwitch::ON);
  EXPECT_EQ(at_one.Get()->hint_style, 1);
  EXPECT_EQ(at_one.Get()->use_antialias,
            font_service::mojom::RenderStyleSwitch::ON);
  EXPECT_EQ(at_one.Get()->use_subpixel_rendering,
            font_service::mojom::RenderStyleSwitch::ON);
  EXPECT_EQ(at_one.Get()->use_subpixel_positioning,
            font_service::mojom::RenderStyleSwitch::OFF);
  base::test::TestFuture<font_service::mojom::FontRenderStylePtr> scaled;
  service->FontRenderStyleForStrike("Noto Sans", 16, false, false, 1.25,
                                    scaled.GetCallback());
  ASSERT_TRUE(scaled.Get());
  EXPECT_EQ(scaled.Get()->use_subpixel_positioning,
            font_service::mojom::RenderStyleSwitch::ON);
  EXPECT_EQ(scaled.Get()->use_hinting,
            font_service::mojom::RenderStyleSwitch::OFF);
}

// A renderer finds local() faces through the font service, above. Chrome's
// font data service has no local matcher outside Windows, so the set's
// service answers no local face, the host's or the set's.
TEST_F(LinuxFontServiceTest, LeavesLocalFacesToTheFontService) {
  mojo::Remote<font_data_service::mojom::FontDataService> service;
  BindLinuxFontDataService("ubuntu-26.04",
                           service.BindNewPipeAndPassReceiver());
  for (const char* name :
       {"LiberationSans", "Noto Sans Regular", "DejaVuSans"}) {
    base::test::TestFuture<font_data_service::mojom::MatchFamilyNameResultPtr>
        local;
    service->MatchLocalFont(name, local.GetCallback());
    EXPECT_FALSE(local.Get()) << name;
  }
  // The set's service outlives the test; let it drop this connection.
  service.reset();
  task_environment_.RunUntilIdle();
}

// Admission tells a family the set does not match from a set the browser
// could not load, whose failure is the browser's, not the Persona's.
TEST_F(LinuxFontServiceTest, TellsAnUnmatchedFamilyFromASetNotLoaded) {
  EXPECT_EQ(MatchLinuxFamily("ubuntu-26.04", "Ubuntu Sans"),
            LinuxFamilyMatch::kMatched);
  EXPECT_EQ(MatchLinuxFamily("ubuntu-26.04", "Cantarell"),
            LinuxFamilyMatch::kNotMatched);
  EXPECT_EQ(MatchLinuxFamily("not-bundled", "Ubuntu Sans"),
            LinuxFamilyMatch::kSetNotLoaded);
  // A set whose configuration fontconfig cannot read.
  base::ScopedTempDir assets;
  ASSERT_TRUE(assets.CreateUniqueTempDir());
  const base::FilePath conf =
      assets.GetPath().AppendASCII("xrio_fonts/unreadable/etc/fonts");
  ASSERT_TRUE(base::CreateDirectory(conf));
  ASSERT_TRUE(base::WriteFile(conf.AppendASCII("fonts.conf"), "not XML"));
  const base::ScopedPathOverride assets_override(base::DIR_ASSETS,
                                                 assets.GetPath());
  EXPECT_EQ(MatchLinuxFamily("unreadable", "Ubuntu Sans"),
            LinuxFamilyMatch::kSetNotLoaded);
}

// The set's configuration names no cache directory, so fontconfig writes
// nothing beside the browser.
TEST(LinuxFontSetLoadTest, WritesNothingIntoTheSet) {
  const int before = CountEntries(Ubuntu2604());
  ASSERT_TRUE(LinuxFontSet::Load(Ubuntu2604()));
  EXPECT_EQ(CountEntries(Ubuntu2604()), before);
}

// A browser installed behind a symlinked directory finds its sets.
TEST(LinuxFontSetLoadTest, LoadsASetThroughASymlinkedDirectory) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath link = temp.GetPath().AppendASCII("ubuntu-26.04");
  ASSERT_TRUE(base::CreateSymbolicLink(Ubuntu2604(), link));
  scoped_refptr<LinuxFontSet> set = LinuxFontSet::Load(link);
  ASSERT_TRUE(set);
  EXPECT_TRUE(set->MatchesFamily("Ubuntu Sans"));
  const auto face = set->MatchLocal("LiberationSans");
  ASSERT_TRUE(face);
  EXPECT_EQ(face->path,
            FontFile("truetype/liberation/LiberationSans-Regular.ttf"));
}

// Mint's fonts-mathjax keeps its fonts outside /usr/share/fonts and links a
// directory there to them, where fontconfig finds them; the set bundles them
// at the link's path.
TEST(LinuxFontSetLoadTest, BundlesTheFontsMintLinksIntoItsFontDirectory) {
  scoped_refptr<LinuxFontSet> set =
      LinuxFontSet::Load(SetDirectory("mint-22.3"));
  ASSERT_TRUE(set);
  EXPECT_TRUE(set->MatchesFamily("MathJax_Main"));
}

// DejaVu Math TeX Gyre's letters from Euler Fraktur are under the AMSFonts
// 2.2 notice, which only upstream DejaVu's LICENSE gives, so Debian's set
// bundles that LICENSE beside the font.
TEST(LinuxFontSetLoadTest, BundlesDejaVusUpstreamLicenseBesideItsMathFont) {
  const base::FilePath dejavu =
      SetDirectory("debian-13-gnome")
          .AppendASCII("usr/share/fonts/truetype/dejavu");
  EXPECT_TRUE(base::PathExists(dejavu.AppendASCII("DejaVuMathTeXGyre.ttf")));
  std::string license;
  ASSERT_TRUE(base::ReadFileToString(dejavu.AppendASCII("DejaVu-2.37-LICENSE"),
                                     &license));
  EXPECT_NE(license.find("AMSFonts (v. 2.2) copyright"), std::string::npos);
}

TEST(LinuxFontSetLoadTest, LoadsNothingFromADirectoryWithoutASet) {
  EXPECT_FALSE(LinuxFontSet::Load(SessionFonts::Directory()));
}

// A set the browser presents, with what its distribution's desktop gives.
struct PresentedSet {
  const char* name;
  // What fc-match gave for sans-serif and serif, which the set also gives
  // for sans: on the Ubuntu 26.04 laptop (2026-10-18), and for the other
  // three on the desktop run headless in a container of its default
  // installation (2026-10-19). Installs from Ubuntu 24.04's, Mint's and
  // Debian's images gave the same.
  const char* sans;
  const char* serif;
  // The first face of fontconfig's sorted list for English text that has a
  // Han character: Noto Sans CJK JP under Ubuntu's language-selector-common
  // rules, as on the laptop, and Droid Sans Fallback on Mint, whose installer
  // removes them, and on Debian, as the installs from their images give it.
  const char* han_fallback;
  // The family the desktop names system-ui by.
  const char* system_ui;
  // How the desktop's default settings have it draw text: subpixel
  // antialiasing on Ubuntu's and Mint's, grayscale on Debian's.
  gfx::FontRenderParams::SubpixelRendering subpixel_rendering;
};

class PresentedLinuxFontSetTest : public testing::TestWithParam<PresentedSet> {
 protected:
  void SetUp() override {
    ASSERT_TRUE(IsPresentedLinuxFontSet(GetParam().name));
    set_ = LinuxFontSet::Load(SetDirectory(GetParam().name));
    ASSERT_TRUE(set_);
  }

  std::optional<std::string> MatchedFamily(std::string_view family) {
    const std::optional<Match> match = MatchInSet(*set_, family);
    if (!match) {
      return std::nullopt;
    }
    return match->family;
  }

  scoped_refptr<LinuxFontSet> set_;
};

// Skia's interface takes fontconfig's choice for sans, serif and monospace;
// for another name, only the family the configuration puts first in its
// place, which for sans-serif on Debian is DejaVu LGC Sans, a family its set
// does not have.
TEST_P(PresentedLinuxFontSetTest, MatchesFamiliesAsItsDistributionDoes) {
  EXPECT_EQ(MatchedFamily("sans"), GetParam().sans);
  EXPECT_EQ(MatchedFamily("serif"), GetParam().serif);
  EXPECT_EQ(MatchedFamily("monospace"), "DejaVu Sans Mono");
  // Liberation's metric-compatible stand-ins, which each of these
  // distributions installs and Google Chrome's package also requires.
  EXPECT_EQ(MatchedFamily("Arial"), "Liberation Sans");
  EXPECT_EQ(MatchedFamily("Times New Roman"), "Liberation Serif");
  EXPECT_TRUE(set_->MatchesFamily(GetParam().system_ui));
}

TEST_P(PresentedLinuxFontSetTest, FallsBackForHanAsItsDistributionDoes) {
  const auto face = set_->FallbackFor(0x4e2d, "en-us");
  ASSERT_TRUE(face);
  EXPECT_EQ(face->family, GetParam().han_fallback);
}

// Chrome's renderers take their text settings from the set's fontconfig
// answer for no family, over the desktop's, which the set's rules agree with.
// Above a scale of 1 glyphs sit at subpixel positions, unhinted.
TEST_P(PresentedLinuxFontSetTest, GivesRenderersItsDesktopsTextSettings) {
  for (const float scale : {1.0f, 1.25f}) {
    gfx::FontRenderParamsQuery query;
    query.device_scale_factor = scale;
    EXPECT_EQ(
        set_->RenderParams(query, LinuxDesktopTextSettings(GetParam().name)),
        LinuxRendererTextSettings(GetParam().name, scale))
        << scale;
  }
  const gfx::FontRenderParams settings =
      LinuxRendererTextSettings(GetParam().name, 1);
  EXPECT_TRUE(settings.antialiasing);
  EXPECT_EQ(settings.hinting, gfx::FontRenderParams::HINTING_SLIGHT);
  EXPECT_EQ(settings.subpixel_rendering, GetParam().subpixel_rendering);
  EXPECT_TRUE(settings.use_bitmaps);
  EXPECT_FALSE(settings.subpixel_positioning);
  EXPECT_TRUE(
      LinuxRendererTextSettings(GetParam().name, 1.25).subpixel_positioning);
}

// Chrome takes the first family of a default list that its font manager
// finds a face for, as Skia's interface over the set does.
TEST_P(PresentedLinuxFontSetTest, KnowsWhichDefaultFamiliesTheSetHas) {
  for (const auto& entry : LinuxFontDefaults()) {
    if (!entry.value.starts_with(",")) {
      continue;
    }
    for (const auto family :
         base::SplitStringPiece(entry.value, ",", base::TRIM_WHITESPACE,
                                base::SPLIT_WANT_NONEMPTY)) {
      EXPECT_EQ(LinuxFontSetHasDefault(GetParam().name, family),
                MatchedFamily(family).has_value())
          << family;
    }
  }
}

// Chrome on Linux sets Noto Nastaliq Urdu for Arabic in Nastaliq, the script
// Chromium 159 gives Urdu and Kashmiri (Aran), for its standard, serif and
// sans-serif families, and no fixed one.
TEST_F(LinuxFontSetTest, SetsChromesNastaliqDefaults) {
  std::vector<GenericFamily> families;
  for (const auto& entry : LinuxFontDefaults()) {
    if (entry.script == "Aran") {
      EXPECT_EQ(entry.value, "Noto Nastaliq Urdu");
      families.push_back(entry.generic);
    }
  }
  EXPECT_EQ(families,
            (std::vector<GenericFamily>{GenericFamily::kStandard,
                                        GenericFamily::kSerif,
                                        GenericFamily::kSansSerif}));
}

constexpr PresentedSet kTestedSets[] = {
    {"debian-13-gnome", "DejaVu Sans", "DejaVu Serif", "Droid Sans Fallback",
     "Cantarell", gfx::FontRenderParams::SUBPIXEL_RENDERING_NONE},
    {"mint-22.3", "Noto Sans", "Noto Serif", "Droid Sans Fallback", "Ubuntu",
     gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB},
    {"ubuntu-24.04", "Noto Sans", "Noto Serif", "Noto Sans CJK JP",
     "Ubuntu Sans", gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB},
    {"ubuntu-26.04", "Noto Sans", "Noto Serif", "Noto Sans CJK JP",
     "Ubuntu Sans", gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB},
};

// A set the browser presents is one this test checks.
TEST(LinuxFontSetLoadTest, ChecksEverySetTheBrowserPresents) {
  std::vector<std::string_view> tested;
  for (const PresentedSet& set : kTestedSets) {
    tested.push_back(set.name);
  }
  EXPECT_EQ(tested, PresentedLinuxFontSets());
}

INSTANTIATE_TEST_SUITE_P(All,
                         PresentedLinuxFontSetTest,
                         testing::ValuesIn(kTestedSets),
                         [](const testing::TestParamInfo<PresentedSet>& info) {
                           std::string name = info.param.name;
                           std::ranges::replace_if(
                               name,
                               [](char c) { return c == '-' || c == '.'; },
                               '_');
                           return name;
                         });

}  // namespace
}  // namespace xrio

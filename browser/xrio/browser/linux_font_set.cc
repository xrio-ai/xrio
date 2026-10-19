// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/linux_font_set.h"

#include <fontconfig/fontconfig.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <utility>
#include <vector>

#include "base/compiler_specific.h"
#include "base/containers/flat_set.h"
#include "base/files/file_util.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/string_util.h"
#include "third_party/blink/public/common/font_access/font_enumeration_table.pb.h"
#include "third_party/skia/include/core/SkFontStyle.h"
#include "third_party/skia/include/core/SkString.h"
// Skia's public headers give an interface over the default fontconfig
// configuration only; one over the set's own configuration needs this
// header of Skia's Linux port.
#include "third_party/skia/src/ports/SkFontConfigInterface_direct.h"  // nogncheck
#include "ui/gfx/font.h"
#include "ui/gfx/linux/fontconfig_util.h"
#include "xrio/browser/linux_fonts.h"

namespace xrio {
namespace {

struct PatternDeleter {
  void operator()(FcPattern* pattern) const { FcPatternDestroy(pattern); }
};
using ScopedPattern = std::unique_ptr<FcPattern, PatternDeleter>;

struct FontSetDeleter {
  void operator()(FcFontSet* set) const { FcFontSetDestroy(set); }
};
using ScopedFontSet = std::unique_ptr<FcFontSet, FontSetDeleter>;

const FcChar8* Chars(const std::string& text) {
  return reinterpret_cast<const FcChar8*>(text.c_str());
}

// A font's file in the set: fontconfig keeps each font's path as the
// distribution has it, without the sysroot.
base::FilePath PathIn(const base::FilePath& root, FcPattern* pattern) {
  std::string file = gfx::GetFilename(pattern);
  if (file.empty()) {
    return base::FilePath();
  }
  return root.Append(base::TrimString(file, "/", base::TRIM_LEADING));
}

LinuxFontSet::Face FaceOf(const base::FilePath& root, FcPattern* pattern) {
  return {
      .path = PathIn(root, pattern),
      .ttc_index = gfx::GetFontTtcIndex(pattern),
      .family = gfx::GetFontName(pattern),
      .bold = gfx::IsFontBold(pattern),
      .italic = gfx::IsFontItalic(pattern),
  };
}

// As gfx's IsValidFontFromPattern: scalable TrueType or CFF fonts the
// browser can read.
bool IsUsable(const base::FilePath& root, FcPattern* pattern) {
  if (!gfx::IsFontScalable(pattern)) {
    return false;
  }
  const std::string format = gfx::GetFontFormat(pattern);
  if (format != "TrueType" && format != "CFF") {
    return false;
  }
  const base::FilePath path = PathIn(root, pattern);
  return !path.empty() && access(path.value().c_str(), R_OK) == 0;
}

// gfx's FontWeightToFCWeight: a CSS weight to fontconfig's nearest.
int FontconfigWeight(gfx::Font::Weight weight) {
  static constexpr std::array<std::pair<int, int>, 8> kUpTo = {{
      {150, FC_WEIGHT_THIN},
      {250, FC_WEIGHT_ULTRALIGHT},
      {350, FC_WEIGHT_LIGHT},
      {450, FC_WEIGHT_NORMAL},
      {550, FC_WEIGHT_MEDIUM},
      {650, FC_WEIGHT_DEMIBOLD},
      {750, FC_WEIGHT_BOLD},
      {850, FC_WEIGHT_ULTRABOLD},
  }};
  for (const auto& [up_to, fontconfig] : kUpTo) {
    if (static_cast<int>(weight) <= up_to) {
      return fontconfig;
    }
  }
  return FC_WEIGHT_BLACK;
}

}  // namespace

// gfx's CachedFontSet: the fonts fontconfig sorts for a language, each with
// the characters it has, in that order.
class LinuxFontSet::SortedFaces {
 public:
  SortedFaces(FcConfig* config,
              const base::FilePath& root,
              const std::string& locale) {
    ScopedPattern pattern(FcPatternCreate());
    if (!locale.empty()) {
      FcPatternAddString(pattern.get(), FC_LANG, Chars(locale));
    }
    FcPatternAddBool(pattern.get(), FC_SCALABLE, FcTrue);
    FcConfigSubstitute(config, pattern.get(), FcMatchPattern);
    FcConfigSetDefaultSubstitute(config, pattern.get());
    if (locale.empty()) {
      FcPatternDel(pattern.get(), FC_LANG);
    }
    FcResult result;
    set_.reset(FcFontSort(config, pattern.get(), FcFalse, nullptr, &result));
    if (!set_) {
      return;
    }
    for (int i = 0; i < set_->nfont; ++i) {
      FcPattern* font = UNSAFE_TODO(set_->fonts[i]);
      FcCharSet* characters = nullptr;
      if (IsUsable(root, font) &&
          FcPatternGetCharSet(font, FC_CHARSET, 0, &characters) ==
              FcResultMatch) {
        faces_.push_back({FaceOf(root, font), characters});
      }
    }
  }

  std::optional<Face> For(uint32_t character) const {
    for (const auto& [face, characters] : faces_) {
      if (FcCharSetHasChar(characters, character)) {
        return face;
      }
    }
    return std::nullopt;
  }

 private:
  // Declared first, so that the character sets it owns outlive `faces_`.
  ScopedFontSet set_;
  std::vector<std::pair<Face, raw_ptr<FcCharSet>>> faces_;
};

// static
scoped_refptr<LinuxFontSet> LinuxFontSet::Load(const base::FilePath& path) {
  // fontconfig keeps a sysroot as its real path, and reads a path that does
  // not start with it below it. So a set reached through a symlinked
  // directory, as a browser installed behind one is, loads from its real
  // path, or fontconfig would look for its configuration below it twice.
  const base::FilePath root = base::MakeAbsoluteFilePath(path);
  if (root.empty()) {
    return nullptr;
  }
  const base::FilePath fonts_conf = root.Append("etc/fonts/fonts.conf");
  if (!base::PathExists(fonts_conf)) {
    return nullptr;
  }
  FcConfig* config = FcConfigCreate();
  // fontconfig then reads every path of the configuration, and the fonts'
  // own, below the set's directory.
  FcConfigSetSysRoot(config, Chars(root.value()));
  if (!FcConfigParseAndLoad(config, Chars(fonts_conf.value()), FcTrue) ||
      !FcConfigBuildFonts(config)) {
    FcConfigDestroy(config);
    return nullptr;
  }
  // The bundled files never change.
  FcConfigSetRescanInterval(config, 0);
  return base::WrapRefCounted(new LinuxFontSet(root, config));
}

LinuxFontSet::LinuxFontSet(base::FilePath root, FcConfig* config)
    : root_(std::move(root)), config_(config) {
  DETACH_FROM_SEQUENCE(sequence_checker_);
}

LinuxFontSet::~LinuxFontSet() = default;

void LinuxFontSet::FcConfigDeleter::operator()(FcConfig* config) const {
  FcConfigDestroy(config);
}

sk_sp<SkFontConfigInterface> LinuxFontSet::CreateInterface() const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // The interface destroys the reference it is given.
  return sk_make_sp<SkFontConfigInterfaceDirect>(
      FcConfigReference(config_.get()));
}

bool LinuxFontSet::MatchesFamily(const std::string& family) const {
  SkFontConfigInterface::FontIdentity identity;
  SkString matched_family;
  SkFontStyle matched_style;
  return CreateInterface()->matchFamilyName(family.c_str(), SkFontStyle(),
                                            &identity, &matched_family,
                                            &matched_style);
}

std::optional<LinuxFontSet::Face> LinuxFontSet::FallbackFor(
    uint32_t character,
    const std::string& locale) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto& sorted = sorted_by_locale_[locale];
  if (!sorted) {
    sorted = std::make_unique<SortedFaces>(config_.get(), root_, locale);
  }
  return sorted->For(character);
}

gfx::FontRenderParams LinuxFontSet::RenderParams(
    const gfx::FontRenderParamsQuery& query,
    const gfx::FontRenderParams& desktop) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  gfx::FontRenderParams params = desktop;

  // gfx::QueryFontconfig, with the set's configuration.
  ScopedPattern pattern(FcPatternCreate());
  FcPatternAddBool(pattern.get(), FC_SCALABLE, FcTrue);
  FcPatternAddString(pattern.get(), FC_FONT_WRAPPER,
                     reinterpret_cast<const FcChar8*>("SFNT"));
  for (const std::string& family : query.families) {
    FcPatternAddString(pattern.get(), FC_FAMILY, Chars(family));
  }
  if (query.pixel_size > 0) {
    FcPatternAddDouble(pattern.get(), FC_PIXEL_SIZE, query.pixel_size);
  }
  if (query.point_size > 0) {
    FcPatternAddInteger(pattern.get(), FC_SIZE, query.point_size);
  }
  if (query.style >= 0) {
    FcPatternAddInteger(
        pattern.get(), FC_SLANT,
        (query.style & gfx::Font::ITALIC) ? FC_SLANT_ITALIC : FC_SLANT_ROMAN);
  }
  if (query.weight != gfx::Font::Weight::INVALID) {
    FcPatternAddInteger(pattern.get(), FC_WEIGHT,
                        FontconfigWeight(query.weight));
  }
  FcConfigSubstitute(config_.get(), pattern.get(), FcMatchPattern);
  FcConfigSetDefaultSubstitute(config_.get(), pattern.get());
  ScopedPattern result;
  if (query.is_empty()) {
    // The settings for no family or size, as the defaults.
    result.reset(FcPatternDuplicate(pattern.get()));
    if (result) {
      FcPatternDel(result.get(), FC_FAMILY);
      FcPatternDel(result.get(), FC_PIXEL_SIZE);
      FcPatternDel(result.get(), FC_SIZE);
      FcConfigSubstituteWithPat(config_.get(), result.get(), pattern.get(),
                                FcMatchFont);
    }
  } else {
    FcResult match;
    result.reset(FcFontMatch(config_.get(), pattern.get(), &match));
  }
  if (result) {
    gfx::GetFontRenderParamsFromFcPattern(result.get(), &params);
  }

  FinishLinuxRenderParams(params, query.device_scale_factor);
  return params;
}

std::optional<LinuxFontSet::Face> LinuxFontSet::MatchLocal(
    std::string_view name) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!base::IsStringUTF8(name)) {
    return std::nullopt;
  }
  const std::string font_name(name);
  for (const char* object : {FC_POSTSCRIPT_NAME, FC_FULLNAME}) {
    ScopedPattern pattern(FcPatternCreate());
    FcPatternAddString(pattern.get(), object, Chars(font_name));
    FcPatternAddBool(pattern.get(), FC_SCALABLE, FcTrue);
    FcObjectSet* objects = FcObjectSetBuild(FC_FILE, FC_INDEX, nullptr);
    ScopedFontSet fonts(FcFontList(config_.get(), pattern.get(), objects));
    FcObjectSetDestroy(objects);
    if (!fonts || fonts->nfont == 0) {
      continue;
    }
    // Chrome looks at the first font alone, and keeps it only if it is an
    // SFNT font, by its file's extension, that it can read; else it tries
    // the next name.
    FcPattern* first = UNSAFE_TODO(fonts->fonts[0]);
    const base::FilePath path = PathIn(root_, first);
    static constexpr std::array<std::string_view, 6> kSfntExtensions = {
        ".ttf", ".otc", ".TTF", ".ttc", ".otf", ".OTF"};
    const bool sfnt =
        std::ranges::any_of(kSfntExtensions, [&](std::string_view extension) {
          return path.value().ends_with(extension);
        });
    if (sfnt && gfx::GetFontTtcIndex(first) >= 0 &&
        base::PathIsReadable(path)) {
      return FaceOf(root_, first);
    }
  }
  return std::nullopt;
}

uint32_t LinuxFontSet::FileId(const base::FilePath& path) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  const auto it = std::ranges::find(files_, path);
  if (it != files_.end()) {
    return static_cast<uint32_t>(it - files_.begin());
  }
  files_.push_back(path);
  return static_cast<uint32_t>(files_.size() - 1);
}

base::FilePath LinuxFontSet::FileFor(uint32_t id) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return id < files_.size() ? files_[id] : base::FilePath();
}

base::ReadOnlySharedMemoryRegion LinuxFontSet::FaceTable() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (face_table_.IsValid()) {
    return face_table_.Duplicate();
  }
  // content's FontEnumerationDataSourceLinux, with the set's configuration.
  blink::FontEnumerationTable table;
  base::flat_set<std::string> seen;
  std::vector<blink::FontEnumerationTable_FontData> faces;
  for (const char* format : {"TrueType", "CFF"}) {
    ScopedPattern pattern(FcPatternCreate());
    FcPatternAddBool(pattern.get(), FC_SCALABLE, FcTrue);
    FcPatternAddString(pattern.get(), FC_FONTFORMAT,
                       reinterpret_cast<const FcChar8*>(format));
    FcObjectSet* objects = FcObjectSetBuild(FC_POSTSCRIPT_NAME, FC_FULLNAME,
                                            FC_FAMILY, FC_STYLE, nullptr);
    ScopedFontSet fonts(FcFontList(config_.get(), pattern.get(), objects));
    FcObjectSetDestroy(objects);
    for (int i = 0; fonts && i < fonts->nfont; ++i) {
      FcPattern* font = UNSAFE_TODO(fonts->fonts[i]);
      std::array<FcChar8*, 4> values = {};
      const std::array<const char*, 4> objects_read = {
          FC_POSTSCRIPT_NAME, FC_FULLNAME, FC_FAMILY, FC_STYLE};
      bool complete = true;
      for (size_t j = 0; j < values.size(); ++j) {
        complete = complete && FcPatternGetString(font, objects_read[j], 0,
                                                  &values[j]) == FcResultMatch;
      }
      const auto text = [&](size_t j) {
        return std::string(reinterpret_cast<const char*>(values[j]));
      };
      if (!complete || !seen.insert(text(0)).second) {
        continue;
      }
      blink::FontEnumerationTable_FontData data;
      data.set_postscript_name(text(0));
      data.set_full_name(text(1));
      data.set_family(text(2));
      data.set_style(text(3));
      faces.push_back(std::move(data));
    }
  }
  // Byte-wise by PostScript name, as Chrome sorts the table it lists.
  std::ranges::sort(faces, {},
                    &blink::FontEnumerationTable_FontData::postscript_name);
  for (auto& face : faces) {
    *table.add_fonts() = std::move(face);
  }
  base::MappedReadOnlyRegion region =
      base::ReadOnlySharedMemoryRegion::Create(table.ByteSizeLong());
  if (!region.IsValid() ||
      !table.SerializeToArray(region.mapping.memory(),
                              static_cast<int>(region.mapping.size()))) {
    return base::ReadOnlySharedMemoryRegion();
  }
  face_table_ = std::move(region.region);
  return face_table_.Duplicate();
}

}  // namespace xrio

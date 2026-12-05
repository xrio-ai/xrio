// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_font_service.h"

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/notreached.h"
#include "base/sequence_checker.h"
#include "base/synchronization/lock.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/thread_annotations.h"
#include "components/services/font/public/mojom/font_service.mojom.h"
#include "components/services/font_data/public/mojom/font_data_service.mojom.h"
#include "mojo/public/cpp/bindings/self_owned_receiver.h"
#include "pdf/buildflags.h"
#include "services/service_manager/public/cpp/binder_registry.h"
#include "skia/ext/font_utils.h"
#include "third_party/skia/include/core/SkFontMgr.h"
#include "third_party/skia/include/core/SkFontStyle.h"
#include "third_party/skia/include/core/SkTypeface.h"
#include "xrio/browser/linux_font_service.h"
#include "xrio/browser/linux_fonts.h"
#include "xrio/browser/session_fonts.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/session_fonts.h"

namespace xrio {
namespace {

using Face = SessionFonts::Face;

base::FilePath PathOf(const SessionFonts& fonts, size_t file) {
  return SessionFonts::Directory().AppendASCII(fonts.files()[file]);
}

// An id for a bundled file that is the same in every Session, by which a
// renderer maps each file once.
uint64_t FileId(std::string_view file) {
  const auto faces = StandInFaces();
  for (size_t i = 0; i < faces.size(); ++i) {
    if (faces[i].file == file) {
      return i + 1;
    }
  }
  NOTREACHED();
}

base::File OpenFont(const SessionFonts& fonts, size_t file) {
  return base::File(PathOf(fonts, file),
                    base::File::FLAG_OPEN | base::File::FLAG_READ);
}

// Which characters bundled faces draw, read from each face's file the first
// time a lookup needs it, by memory-mapping the file. One cache serves every
// Session's services, as the bundled files are the same for all.
class Coverage {
 public:
  static Coverage& Get() {
    static base::NoDestructor<Coverage> coverage;
    return *coverage;
  }

  bool Covers(const SessionFonts& fonts, const Face& face, uint32_t character) {
    base::AutoLock lock(lock_);
    auto [it, inserted] =
        typefaces_.try_emplace({fonts.files()[face.file], face.ttc_index});
    if (inserted) {
      it->second = skia::DefaultFontMgr()->makeFromFile(
          PathOf(fonts, face.file).value().c_str(), face.ttc_index);
    }
    return it->second &&
           it->second->unicharToGlyph(static_cast<SkUnichar>(character)) != 0;
  }

  // The first face that draws a character: the requested family's, if it
  // has one, then the fallback faces in order.
  std::optional<Face> FaceForCharacter(const SessionFonts& fonts,
                                       const Face* requested,
                                       uint32_t character,
                                       std::string_view locale) {
    if (requested && Covers(fonts, *requested, character)) {
      return *requested;
    }
    for (const Face* face : fonts.FallbackFaces(character, locale)) {
      if (Covers(fonts, *face, character)) {
        return *face;
      }
    }
    return std::nullopt;
  }

 private:
  base::Lock lock_;
  std::map<std::pair<std::string, int>, sk_sp<SkTypeface>> typefaces_
      GUARDED_BY(lock_);
};

// The font data service of this Chrome, which every family, character and
// local() lookup of a renderer's font manager goes through.
class SessionFontDataService final
    : public font_data_service::mojom::FontDataService {
 public:
  explicit SessionFontDataService(scoped_refptr<const SessionFonts> fonts)
      : fonts_(std::move(fonts)) {}

  void MatchFamilyName(const std::string& family_name,
                       font_data_service::mojom::TypefaceStylePtr style,
                       MatchFamilyNameCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    using font_data_service::mojom::MatchFamilyNameFailure;
    using font_data_service::mojom::MatchFamilyNameResponse;
    const Face* face = fonts_->MatchFamily(family_name, style->weight,
                                           style->width, IsItalic(*style));
    // MatchFamily gives the closest style of a family it has, so no face means
    // no such family in any style, as Chrome's service reports it.
    if (!face) {
      std::move(callback).Run(MatchFamilyNameResponse::NewFailure(
          family_name.empty() ? MatchFamilyNameFailure::kNoMatch
                              : MatchFamilyNameFailure::kNoSuchFamily));
      return;
    }
    auto result = Result(*face);
    if (!result) {
      std::move(callback).Run(
          MatchFamilyNameResponse::NewFailure(MatchFamilyNameFailure::kNoMatch));
      return;
    }
    std::move(callback).Run(
        MatchFamilyNameResponse::NewResult(std::move(result)));
  }

  void MatchFamilyNameCharacter(
      const std::string& family_name,
      font_data_service::mojom::TypefaceStylePtr style,
      const std::vector<std::string>& bcp47s,
      int32_t character,
      MatchFamilyNameCharacterCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    // Skia lists the languages least significant first.
    const std::string_view locale =
        bcp47s.empty() ? std::string_view() : bcp47s.back();
    const Face* requested =
        family_name.empty()
            ? nullptr
            : fonts_->MatchFamily(family_name, style->weight, style->width,
                                  IsItalic(*style));
    const auto face = Coverage::Get().FaceForCharacter(
        *fonts_, requested, static_cast<uint32_t>(character), locale);
    std::move(callback).Run(face ? Result(*face) : nullptr);
  }

  void GetAllFamilyNames(GetAllFamilyNamesCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    std::move(callback).Run(fonts_->FamilyNames());
  }

  // Skia's legacy lookup gives the default face for no family, or for one
  // it cannot find.
  void LegacyMakeTypeface(const std::optional<std::string>& family_name,
                          font_data_service::mojom::TypefaceStylePtr style,
                          LegacyMakeTypefaceCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const bool italic = IsItalic(*style);
    const Face* face = family_name
                           ? fonts_->MatchFamily(*family_name, style->weight,
                                                 style->width, italic)
                           : nullptr;
    std::move(callback).Run(Result(
        face ? *face : fonts_->Default(style->weight, style->width, italic)));
  }

  void MatchLocalFont(const std::string& font_unique_name,
                      MatchLocalFontCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const Face* face = fonts_->MatchLocal(font_unique_name);
    std::move(callback).Run(face ? Result(*face) : nullptr);
  }

 private:
  static bool IsItalic(const font_data_service::mojom::TypefaceStyle& style) {
    return style.slant != font_data_service::mojom::TypefaceSlant::kRoman;
  }

  // The face's bundled file, by a handle the renderer maps once for every
  // face in it, at the face's position on its variable axes.
  font_data_service::mojom::MatchFamilyNameResultPtr Result(
      const Face& face) const {
    base::File file = OpenFont(*fonts_, face.file);
    if (!file.IsValid()) {
      return nullptr;
    }
    auto result = font_data_service::mojom::MatchFamilyNameResult::New();
    result->typeface_data = font_data_service::mojom::TypefaceData::NewFontFile(
        font_data_service::mojom::TypefaceFile::New(
            std::move(file), FileId(fonts_->files()[face.file])));
    result->ttc_index = face.ttc_index;
    std::vector<font_data_service::mojom::CoordinatePtr> coordinates;
    if (face.weight_axis) {
      coordinates.push_back(font_data_service::mojom::Coordinate::New(
          SkSetFourByteTag('w', 'g', 'h', 't'), *face.weight_axis));
    }
    if (face.width_axis) {
      coordinates.push_back(font_data_service::mojom::Coordinate::New(
          SkSetFourByteTag('w', 'd', 't', 'h'), *face.width_axis));
    }
    if (!coordinates.empty()) {
      result->variation_position =
          font_data_service::mojom::VariationPosition::New();
      result->variation_position->coordinateCount =
          static_cast<uint16_t>(coordinates.size());
      result->variation_position->coordinates = std::move(coordinates);
    }
    return result;
  }

  const scoped_refptr<const SessionFonts> fonts_;
  SEQUENCE_CHECKER(sequence_checker_);
};

// The older font service, which a renderer on Linux still asks for a
// character's fallback font and how to draw each font. Its faces carry no
// position on variable axes, so a Session's renderers find local() faces
// through the font data service instead (xrio/renderer/session_local_fonts.h).
class SessionFontService final : public font_service::mojom::FontService {
 public:
  explicit SessionFontService(scoped_refptr<const SessionFonts> fonts)
      : fonts_(std::move(fonts)) {}

  void MatchFamilyName(const std::string& family_name,
                       font_service::mojom::TypefaceStylePtr style,
                       MatchFamilyNameCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const Face* face = fonts_->MatchFamily(
        family_name, style->weight, style->width,
        style->slant != font_service::mojom::TypefaceSlant::ROMAN);
    if (!face) {
      std::move(callback).Run(nullptr, std::string(),
                              font_service::mojom::TypefaceStyle::New());
      return;
    }
    std::move(callback).Run(
        Identity(*face), face->family,
        font_service::mojom::TypefaceStyle::New(
            static_cast<uint16_t>(face->weight),
            static_cast<uint8_t>(face->width),
            face->italic ? font_service::mojom::TypefaceSlant::ITALIC
                         : font_service::mojom::TypefaceSlant::ROMAN));
  }

  void OpenStream(uint32_t id_number, OpenStreamCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    std::move(callback).Run(id_number < fonts_->files().size()
                                ? OpenFont(*fonts_, id_number)
                                : base::File());
  }

  void FallbackFontForCharacter(
      uint32_t character,
      const std::string& locale,
      FallbackFontForCharacterCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const auto face =
        Coverage::Get().FaceForCharacter(*fonts_, nullptr, character, locale);
    if (!face) {
      std::move(callback).Run(nullptr, std::string(), false, false);
      return;
    }
    std::move(callback).Run(Identity(*face), face->family,
                            face->weight >= SkFontStyle::kSemiBold_Weight,
                            face->italic);
  }

  // Natural advances, as DirectWrite lays text out on Windows: subpixel
  // positions and no hinting, so that each advance is the font's own.
  void FontRenderStyleForStrike(
      const std::string& family,
      uint32_t size,
      bool is_bold,
      bool is_italic,
      float device_scale_factor,
      FontRenderStyleForStrikeCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    using Switch = font_service::mojom::RenderStyleSwitch;
    std::move(callback).Run(font_service::mojom::FontRenderStyle::New(
        /*use_bitmaps=*/Switch::OFF, /*use_autohint=*/Switch::OFF,
        /*use_hinting=*/Switch::OFF, /*hint_style=*/0,
        /*use_antialias=*/Switch::ON,
        /*use_subpixel_rendering=*/Switch::NO_PREFERENCE,
        /*use_subpixel_positioning=*/Switch::ON));
  }

  void MatchFontByPostscriptNameOrFullFontName(
      const std::string& postscript_name_or_full_font_name,
      MatchFontByPostscriptNameOrFullFontNameCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const Face* face = fonts_->MatchLocal(postscript_name_or_full_font_name);
    std::move(callback).Run(face ? Identity(*face) : nullptr);
  }

#if BUILDFLAG(ENABLE_PDF)
  // The PDF viewer's fonts come from the Session's too.
  void MatchFontWithFallback(const std::string& family,
                             bool is_bold,
                             bool is_italic,
                             uint32_t charset,
                             uint32_t fallback_family_type,
                             MatchFontWithFallbackCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const int weight = is_bold ? 700 : 400;
    const Face* face =
        fonts_->MatchFamily(family, weight, kNormalFontWidth, is_italic);
    std::move(callback).Run(OpenFont(
        *fonts_,
        face ? face->file
             : fonts_->Default(weight, kNormalFontWidth, is_italic).file));
  }
#endif

 private:
  font_service::mojom::FontIdentityPtr Identity(const Face& face) const {
    return font_service::mojom::FontIdentity::New(
        static_cast<uint32_t>(face.file), face.ttc_index,
        PathOf(*fonts_, face.file));
  }

  const scoped_refptr<const SessionFonts> fonts_;
  SEQUENCE_CHECKER(sequence_checker_);
};

}  // namespace

const scoped_refptr<base::SequencedTaskRunner>& SessionFontTaskRunner() {
  static base::NoDestructor<scoped_refptr<base::SequencedTaskRunner>> runner(
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_BLOCKING,
           base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN}));
  return *runner;
}

void AddSessionFontServices(const content::BrowserContext& context,
                            service_manager::BinderRegistry& registry) {
  const SessionSettings* settings = SessionSettings::Get(context);
  // A Session without a Persona finds the machine's fonts, as Chrome's do.
  if (!settings || !settings->fonts()) {
    return;
  }
  if (const std::string& font_set = settings->fonts()->linux_font_set();
      !font_set.empty()) {
    registry.AddInterface(
        base::BindRepeating(&BindLinuxFontDataService, font_set),
        SessionFontTaskRunner());
    registry.AddInterface(
        base::BindRepeating(&BindLinuxFontService, font_set,
                            LinuxDesktopTextSettings(font_set)),
        SessionFontTaskRunner());
    return;
  }
  registry.AddInterface(
      base::BindRepeating(&BindSessionFontDataService, settings->fonts()),
      SessionFontTaskRunner());
  registry.AddInterface(
      base::BindRepeating(&BindSessionFontService, settings->fonts()),
      SessionFontTaskRunner());
}

void BindSessionFontDataService(
    scoped_refptr<const SessionFonts> fonts,
    mojo::PendingReceiver<font_data_service::mojom::FontDataService> receiver) {
  mojo::MakeSelfOwnedReceiver(
      std::make_unique<SessionFontDataService>(std::move(fonts)),
      std::move(receiver));
}

void BindSessionFontService(
    scoped_refptr<const SessionFonts> fonts,
    mojo::PendingReceiver<font_service::mojom::FontService> receiver) {
  mojo::MakeSelfOwnedReceiver(
      std::make_unique<SessionFontService>(std::move(fonts)),
      std::move(receiver));
}

}  // namespace xrio

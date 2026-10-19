// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/linux_font_service.h"

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/files/file.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/notreached.h"
#include "base/task/sequenced_task_runner.h"
#include "components/services/font/public/mojom/font_service.mojom.h"
#include "components/services/font_data/font_data_service_impl.h"
#include "mojo/public/cpp/bindings/self_owned_receiver.h"
#include "pdf/buildflags.h"
#include "third_party/skia/include/core/SkFontStyle.h"
#include "third_party/skia/include/ports/SkFontConfigInterface.h"
#include "third_party/skia/include/ports/SkFontMgr_FontConfigInterface.h"
#include "third_party/skia/include/ports/SkFontScanner_Fontations.h"
#include "ui/gfx/font.h"
#include "xrio/browser/linux_font_set.h"
#include "xrio/browser/session_font_service.h"
#include "xrio/browser/session_fonts.h"

namespace xrio {
namespace {

using font_service::mojom::RenderStyleSwitch;

// As components/services/font's ConvertHinting.
int Hinting(gfx::FontRenderParams::Hinting hinting) {
  switch (hinting) {
    case gfx::FontRenderParams::HINTING_NONE:
      return 0;
    case gfx::FontRenderParams::HINTING_SLIGHT:
      return 1;
    case gfx::FontRenderParams::HINTING_MEDIUM:
      return 2;
    case gfx::FontRenderParams::HINTING_FULL:
      return 3;
  }
  NOTREACHED();
}

RenderStyleSwitch Switch(bool on) {
  return on ? RenderStyleSwitch::ON : RenderStyleSwitch::OFF;
}

std::map<std::string, scoped_refptr<LinuxFontSet>>& LoadedSets() {
  static base::NoDestructor<std::map<std::string, scoped_refptr<LinuxFontSet>>>
      sets;
  return *sets;
}

// The font set's own font data service, which caches the typefaces and
// mapped files every Session of the set shares.
font_data_service::FontDataServiceImpl* DataService(
    const std::string& font_set) {
  static base::NoDestructor<std::map<
      std::string, std::unique_ptr<font_data_service::FontDataServiceImpl>>>
      services;
  auto [it, inserted] = services->try_emplace(font_set);
  if (inserted) {
    if (scoped_refptr<LinuxFontSet> set = GetLinuxFontSet(font_set)) {
      // skia::DefaultFontMgr on Linux, over the set: fontconfig's interface
      // with the Fontations scanner, which Chrome 154 always takes there
      // (skia/ext/font_utils.cc).
      it->second = std::make_unique<font_data_service::FontDataServiceImpl>(
          SkFontMgr_New_FCI(set->CreateInterface(),
                            SkFontScanner_Make_Fontations()));
    }
  }
  return it->second.get();
}

// Chrome's font service on Linux (components/services/font's
// FontServiceApp), with a Session's font set in place of the system's
// fontconfig, and its desktop's settings in place of the host's.
class LinuxFontService final : public font_service::mojom::FontService {
 public:
  LinuxFontService(scoped_refptr<LinuxFontSet> set,
                   const gfx::FontRenderParams& desktop)
      : set_(std::move(set)),
        interface_(set_->CreateInterface()),
        desktop_(desktop) {}

  void MatchFamilyName(const std::string& family_name,
                       font_service::mojom::TypefaceStylePtr requested_style,
                       MatchFamilyNameCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    SkFontConfigInterface::FontIdentity identity;
    SkString family;
    SkFontStyle style;
    const SkFontStyle requested(
        requested_style->weight, requested_style->width,
        static_cast<SkFontStyle::Slant>(requested_style->slant));
    auto result_style = font_service::mojom::TypefaceStyle::New();
    if (!interface_->matchFamilyName(family_name.c_str(), requested, &identity,
                                     &family, &style)) {
      result_style->weight = SkFontStyle().weight();
      result_style->width = SkFontStyle().width();
      result_style->slant = static_cast<font_service::mojom::TypefaceSlant>(
          SkFontStyle().slant());
      std::move(callback).Run(nullptr, family.c_str(), std::move(result_style));
      return;
    }
    const base::FilePath path(identity.fString.c_str());
    result_style->weight = style.weight();
    result_style->width = style.width();
    result_style->slant =
        static_cast<font_service::mojom::TypefaceSlant>(style.slant());
    std::move(callback).Run(Identity(path, identity.fTTCIndex), family.c_str(),
                            std::move(result_style));
  }

  void OpenStream(uint32_t id, OpenStreamCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    base::File file;
    if (const base::FilePath path = set_->FileFor(id); !path.empty()) {
      file = base::File(path, base::File::FLAG_OPEN | base::File::FLAG_READ);
    }
    std::move(callback).Run(std::move(file));
  }

  void FallbackFontForCharacter(
      uint32_t character,
      const std::string& locale,
      FallbackFontForCharacterCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const std::optional<LinuxFontSet::Face> face =
        set_->FallbackFor(character, locale);
    if (!face) {
      std::move(callback).Run(nullptr, "", false, false);
      return;
    }
    std::move(callback).Run(Identity(face->path, face->ttc_index), face->family,
                            face->bold, face->italic);
  }

  void FontRenderStyleForStrike(
      const std::string& family,
      uint32_t size,
      bool is_bold,
      bool is_italic,
      float device_scale_factor,
      FontRenderStyleForStrikeCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    gfx::FontRenderParamsQuery query;
    query.device_scale_factor = device_scale_factor;
    query.families.push_back(family);
    query.pixel_size = size;
    query.style = is_italic ? gfx::Font::ITALIC : 0;
    query.weight =
        is_bold ? gfx::Font::Weight::BOLD : gfx::Font::Weight::NORMAL;
    const gfx::FontRenderParams params = set_->RenderParams(query, desktop_);
    std::move(callback).Run(font_service::mojom::FontRenderStyle::New(
        Switch(params.use_bitmaps), Switch(params.autohinter),
        Switch(params.hinting != gfx::FontRenderParams::HINTING_NONE),
        Hinting(params.hinting), Switch(params.antialiasing),
        Switch(params.subpixel_rendering !=
               gfx::FontRenderParams::SUBPIXEL_RENDERING_NONE),
        Switch(params.subpixel_positioning)));
  }

  void MatchFontByPostscriptNameOrFullFontName(
      const std::string& name,
      MatchFontByPostscriptNameOrFullFontNameCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const std::optional<LinuxFontSet::Face> face = set_->MatchLocal(name);
    std::move(callback).Run(face ? Identity(face->path, face->ttc_index)
                                 : nullptr);
  }

#if BUILDFLAG(ENABLE_PDF)
  // For the PDF viewer, which Chrome answers with the first SFNT font of a
  // sort by the family and the charset's languages: here the face the
  // family matches, else the set's sans-serif.
  void MatchFontWithFallback(const std::string& family,
                             bool is_bold,
                             bool is_italic,
                             uint32_t charset,
                             uint32_t fallback_family_type,
                             MatchFontWithFallbackCallback callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    SkFontConfigInterface::FontIdentity identity;
    SkString matched_family;
    SkFontStyle style;
    const SkFontStyle requested(
        is_bold ? SkFontStyle::kBold_Weight : SkFontStyle::kNormal_Weight,
        SkFontStyle::kNormal_Width,
        is_italic ? SkFontStyle::kItalic_Slant : SkFontStyle::kUpright_Slant);
    base::File file;
    if (interface_->matchFamilyName(family.c_str(), requested, &identity,
                                    &matched_family, &style) ||
        interface_->matchFamilyName("sans-serif", requested, &identity,
                                    &matched_family, &style)) {
      file = base::File(base::FilePath(identity.fString.c_str()),
                        base::File::FLAG_OPEN | base::File::FLAG_READ);
    }
    std::move(callback).Run(std::move(file));
  }
#endif  // BUILDFLAG(ENABLE_PDF)

 private:
  // The font's identity for the renderer, which opens the file by its id.
  font_service::mojom::FontIdentityPtr Identity(const base::FilePath& path,
                                                int ttc_index) {
    return font_service::mojom::FontIdentity::New(set_->FileId(path), ttc_index,
                                                  path);
  }

  const scoped_refptr<LinuxFontSet> set_;
  const sk_sp<SkFontConfigInterface> interface_;
  const gfx::FontRenderParams desktop_;
  SEQUENCE_CHECKER(sequence_checker_);
};

}  // namespace

scoped_refptr<LinuxFontSet> GetLinuxFontSet(const std::string& font_set) {
  auto [it, inserted] = LoadedSets().try_emplace(font_set);
  if (inserted) {
    it->second =
        LinuxFontSet::Load(SessionFonts::Directory().AppendASCII(font_set));
  }
  return it->second;
}

LinuxFamilyMatch MatchLinuxFamily(const std::string& font_set,
                                  const std::string& family) {
  scoped_refptr<LinuxFontSet> set = GetLinuxFontSet(font_set);
  if (!set) {
    return LinuxFamilyMatch::kSetNotLoaded;
  }
  return set->MatchesFamily(family) ? LinuxFamilyMatch::kMatched
                                    : LinuxFamilyMatch::kNotMatched;
}

void MatchLinuxSystemUiFamily(
    const std::string& font_set,
    const std::string& family,
    base::OnceCallback<void(LinuxFamilyMatch)> reply) {
  SessionFontTaskRunner()->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce(&MatchLinuxFamily, font_set, family),
      std::move(reply));
}

void ListLinuxFontSetFaces(
    const std::string& font_set,
    base::OnceCallback<void(base::ReadOnlySharedMemoryRegion)> reply) {
  SessionFontTaskRunner()->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](const std::string& font_set) {
            scoped_refptr<LinuxFontSet> set = GetLinuxFontSet(font_set);
            return set ? set->FaceTable() : base::ReadOnlySharedMemoryRegion();
          },
          font_set),
      std::move(reply));
}

void BindLinuxFontDataService(
    const std::string& font_set,
    mojo::PendingReceiver<font_data_service::mojom::FontDataService> receiver) {
  // Admission refuses a Persona whose font set the browser cannot load.
  if (auto* service = DataService(font_set)) {
    service->BindReceiver(std::move(receiver));
  } else {
    LOG(ERROR) << "font set " << font_set << " could not be loaded";
  }
}

void BindLinuxFontService(
    const std::string& font_set,
    const gfx::FontRenderParams& desktop,
    mojo::PendingReceiver<font_service::mojom::FontService> receiver) {
  scoped_refptr<LinuxFontSet> set = GetLinuxFontSet(font_set);
  if (!set) {
    LOG(ERROR) << "font set " << font_set << " could not be loaded";
    return;
  }
  mojo::MakeSelfOwnedReceiver(
      std::make_unique<LinuxFontService>(std::move(set), desktop),
      std::move(receiver));
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/session_local_fonts.h"

#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/memory_mapped_file.h"
#include "base/no_destructor.h"
#include "base/synchronization/lock.h"
#include "base/thread_annotations.h"
#include "components/services/font_data/public/mojom/font_data_service.mojom.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "skia/ext/font_utils.h"
#include "third_party/skia/include/core/SkFontArguments.h"
#include "third_party/skia/include/core/SkFontMgr.h"
#include "third_party/skia/include/core/SkStream.h"
#include "third_party/skia/include/core/SkTypeface.h"
#include "xrio/common/session_fonts.h"

namespace xrio {
namespace {

// The bundled files a renderer has mapped, by the id the Session's service
// gives each, kept for the renderer's life, as its font data manager keeps
// its own: one mapping and one descriptor per file, however many faces
// local() finds in it. A mapping per face would hold a descriptor per face,
// and a page that loads a thousand faces would run the renderer out of them.
class MappedFiles {
 public:
  static MappedFiles& Get() {
    static base::NoDestructor<MappedFiles> files;
    return *files;
  }

  // The file's bytes; empty when it cannot be mapped. Takes the file's
  // handle the first time, and leaves it to close later.
  base::span<const uint8_t> Map(font_data_service::mojom::TypefaceFile& file) {
    base::AutoLock lock(lock_);
    std::unique_ptr<base::MemoryMappedFile>& mapping = files_[file.id];
    if (!mapping) {
      auto new_mapping = std::make_unique<base::MemoryMappedFile>();
      if (!new_mapping->Initialize(std::move(file.file_handle))) {
        return {};
      }
      mapping = std::move(new_mapping);
    }
    return mapping->bytes();
  }

 private:
  base::Lock lock_;
  std::map<uint64_t, std::unique_ptr<base::MemoryMappedFile>> files_
      GUARDED_BY(lock_);
};

// The face the Session's font data service finds by the name, at the
// face's position on its variable axes.
sk_sp<SkTypeface> FindLocalFace(
    std::string_view unique_name,
    base::FunctionRef<void(mojo::GenericPendingReceiver)> bind) {
  mojo::Remote<font_data_service::mojom::FontDataService> service;
  bind(mojo::GenericPendingReceiver(service.BindNewPipeAndPassReceiver()));
  font_data_service::mojom::MatchFamilyNameResultPtr result;
  if (!service->MatchLocalFont(std::string(unique_name), &result) || !result ||
      !result->typeface_data) {
    return nullptr;
  }
  // The Session's service answers with its bundled files.
  if (!result->typeface_data->is_font_file()) {
    return nullptr;
  }
  const base::span<const uint8_t> bytes =
      MappedFiles::Get().Map(*result->typeface_data->get_font_file());
  if (bytes.empty()) {
    return nullptr;
  }
  SkFontArguments arguments;
  arguments.setCollectionIndex(result->ttc_index);
  std::vector<SkFontArguments::VariationPosition::Coordinate> coordinates;
  if (result->variation_position) {
    for (const auto& coordinate : result->variation_position->coordinates) {
      coordinates.push_back({coordinate->axis, coordinate->value});
    }
    arguments.setVariationDesignPosition(
        {coordinates.data(), static_cast<int>(coordinates.size())});
  }
  return skia::DefaultFontMgr()->makeFromStream(
      SkMemoryStream::MakeDirect(bytes.data(), bytes.size()), arguments);
}

}  // namespace

std::optional<sk_sp<SkTypeface>> MatchSessionLocalFace(
    std::string_view unique_name,
    base::FunctionRef<void(mojo::GenericPendingReceiver)> bind) {
  if (!IsSessionFontRenderer()) {
    return std::nullopt;
  }
  return FindLocalFace(unique_name, bind);
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_LOCALE_PACK_H_
#define XRIO_COMMON_SESSION_LOCALE_PACK_H_

#include <optional>
#include <utility>

#include "base/files/file.h"
#include "base/files/memory_mapped_file.h"
#include "build/build_config.h"
#include "xrio/common/session_locale.h"

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
#include "base/file_descriptor_store.h"
#endif

namespace xrio {

inline constexpr char kSessionLocalePackFileKey[] = "session-locale-pack";

// Native preload transport owns the descriptor until locale-only replacement.
struct SessionLocalePack {
  base::File file;
  base::MemoryMappedFile::Region region;
};

// Takes the assigned pack once without reopening a path inside the sandbox.
inline std::optional<SessionLocalePack> TakeSessionLocalePack() {
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  if (GetSessionLocale()) {
    base::MemoryMappedFile::Region region;
    auto descriptor = base::FileDescriptorStore::GetInstance().MaybeTakeFD(
        kSessionLocalePackFileKey, &region);
    if (descriptor.is_valid()) {
      return SessionLocalePack{base::File(std::move(descriptor)), region};
    }
  }
#endif
  return std::nullopt;
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_LOCALE_PACK_H_

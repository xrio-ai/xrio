// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/code_integrity_libraries.h"

#include "xrio/browser/codecs_buildflags.h"

namespace xrio {

namespace {

#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
constexpr std::wstring_view kRendererLibraries[] = {L"ffmpeg.dll"};
#endif

}  // namespace

base::span<const std::wstring_view> LibrariesAdmittedUnderCodeIntegrity(
    sandbox::mojom::Sandbox sandbox_type) {
#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
  if (sandbox_type == sandbox::mojom::Sandbox::kRenderer) {
    return kRendererLibraries;
  }
#endif
  return {};
}

}  // namespace xrio

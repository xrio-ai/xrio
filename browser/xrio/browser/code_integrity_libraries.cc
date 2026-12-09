// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/code_integrity_libraries.h"

#include "build/build_config.h"
#include "xrio/browser/codecs_buildflags.h"

namespace xrio {

namespace {

#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
constexpr std::wstring_view kCodecLibraries[] = {L"ffmpeg.dll"};

// The process types that run at Chromium's defaults, load chrome.dll under
// the rule, and so load its import, the codec library.
bool LoadsTheCodecLibrary(sandbox::mojom::Sandbox sandbox_type) {
  switch (sandbox_type) {
    case sandbox::mojom::Sandbox::kRenderer:
#if BUILDFLAG(IS_WIN)
    case sandbox::mojom::Sandbox::kWebNNModelCompilation:
#endif
      return true;
    default:
      return false;
  }
}
#endif

}  // namespace

base::span<const std::wstring_view> LibrariesAdmittedUnderCodeIntegrity(
    sandbox::mojom::Sandbox sandbox_type) {
#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
  if (LoadsTheCodecLibrary(sandbox_type)) {
    return kCodecLibraries;
  }
#endif
  return {};
}

}  // namespace xrio

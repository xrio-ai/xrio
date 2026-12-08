// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_CODE_INTEGRITY_LIBRARIES_H_
#define XRIO_BROWSER_CODE_INTEGRITY_LIBRARIES_H_

#include <string_view>

#include "base/containers/span.h"
#include "sandbox/policy/mojom/sandbox.mojom-shared.h"

namespace xrio {

// The libraries of Xrio Browser's own, beside chrome.dll and chrome_elf.dll,
// that a child process of `sandbox_type` must load on Windows, where its
// sandbox admits only images Microsoft signed and the libraries the browser
// names. The browser names each by its full path in its own folder, as it
// names chrome.dll, never by a pattern.
//
// Xrio Browser builds its codecs as a library of their own, ffmpeg.dll, so
// that they can be swapped without rebuilding the browser, and chrome.dll
// imports it. Chrome links them into chrome.dll, so it names no such library;
// without it, a renderer exits as it starts. Only renderers get it: every
// other process keeps Chrome's rule.
base::span<const std::wstring_view> LibrariesAdmittedUnderCodeIntegrity(
    sandbox::mojom::Sandbox sandbox_type);

}  // namespace xrio

#endif  // XRIO_BROWSER_CODE_INTEGRITY_LIBRARIES_H_

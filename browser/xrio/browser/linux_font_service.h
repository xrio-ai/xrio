// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_LINUX_FONT_SERVICE_H_
#define XRIO_BROWSER_LINUX_FONT_SERVICE_H_

#include <string>

#include "base/functional/callback_forward.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/scoped_refptr.h"
#include "components/services/font/public/mojom/font_service.mojom-forward.h"
#include "components/services/font_data/public/mojom/font_data_service.mojom-forward.h"
#include "content/common/content_export.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "ui/gfx/font_render_params.h"

namespace xrio {

class LinuxFontSet;

// The font set a Linux Persona's desktop has, by its name in the Persona,
// loaded the first time a Session asks for it, or null when the browser does
// not bundle it or fontconfig cannot load it. Runs on the sequence that
// serves every Session's fonts.
CONTENT_EXPORT scoped_refptr<LinuxFontSet> GetLinuxFontSet(
    const std::string& font_set);

// Whether a Linux font set's fontconfig matches a family, or that the
// browser could not load the set, which is the browser's failure and not
// its Persona's. Runs on the sequence that serves every Session's fonts.
enum class LinuxFamilyMatch { kSetNotLoaded, kNotMatched, kMatched };
CONTENT_EXPORT LinuxFamilyMatch MatchLinuxFamily(const std::string& font_set,
                                                 const std::string& family);

// Loads a Linux font set on the sequence that serves every Session's fonts,
// and replies on the caller's whether its fontconfig matches `family`.
// Chrome on Linux names system-ui by the desktop's interface family only
// when fontconfig matches it, and by "sans" otherwise (ui/gfx's
// PlatformFontSkia). Loading the set before a Session's renderer asks for it
// also keeps the Session's first page from waiting at its first text for
// fontconfig to scan the set's files.
CONTENT_EXPORT void MatchLinuxSystemUiFamily(
    const std::string& font_set,
    const std::string& family,
    base::OnceCallback<void(LinuxFamilyMatch)> reply);

// Lists a Linux font set's faces for the Local Font Access API, on the
// sequence that serves every Session's fonts, replying on the caller's.
CONTENT_EXPORT void ListLinuxFontSetFaces(
    const std::string& font_set,
    base::OnceCallback<void(base::ReadOnlySharedMemoryRegion)> reply);

// Binds a Linux Session renderer's font data service, Chrome's own, matching
// families through Skia's interface over the Session's font set. One service
// serves every Session of a set.
CONTENT_EXPORT void BindLinuxFontDataService(
    const std::string& font_set,
    mojo::PendingReceiver<font_data_service::mojom::FontDataService> receiver);

// Binds a Linux Session renderer's font service, which answers as Chrome's
// on Linux does, from the Session's font set and its desktop's text
// settings.
CONTENT_EXPORT void BindLinuxFontService(
    const std::string& font_set,
    const gfx::FontRenderParams& desktop,
    mojo::PendingReceiver<font_service::mojom::FontService> receiver);

}  // namespace xrio

#endif  // XRIO_BROWSER_LINUX_FONT_SERVICE_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_FONT_SERVICE_H_
#define XRIO_BROWSER_SESSION_FONT_SERVICE_H_

#include "base/memory/scoped_refptr.h"
#include "base/task/sequenced_task_runner.h"
#include "content/common/content_export.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "services/service_manager/public/cpp/binder_registry.h"

namespace content {
class BrowserContext;
}

namespace font_data_service::mojom {
class FontDataService;
}

namespace font_service::mojom {
class FontService;
}

namespace xrio {

class SessionFonts;

// The one sequence that serves every Session's fonts and opens their files.
CONTENT_EXPORT const scoped_refptr<base::SequencedTaskRunner>&
SessionFontTaskRunner();

// Gives a Session's renderers font services of their own, which find only
// the Session's fonts, in place of the browser's, which find the host's. A
// renderer belongs to one BrowserContext, and every font it draws comes
// through these two interfaces, so no font of the host can reach its pages.
// Does nothing for a context without Session settings.
CONTENT_EXPORT void AddSessionFontServices(
    const content::BrowserContext& context,
    service_manager::BinderRegistry& registry);

// Binds one renderer's services to a Session's fonts, on the sequence that
// serves every Session's fonts, where they read the bundled files.
CONTENT_EXPORT void BindSessionFontDataService(
    scoped_refptr<const SessionFonts> fonts,
    mojo::PendingReceiver<font_data_service::mojom::FontDataService> receiver);
CONTENT_EXPORT void BindSessionFontService(
    scoped_refptr<const SessionFonts> fonts,
    mojo::PendingReceiver<font_service::mojom::FontService> receiver);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_FONT_SERVICE_H_

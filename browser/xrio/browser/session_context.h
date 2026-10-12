// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_CONTEXT_H_
#define XRIO_BROWSER_SESSION_CONTEXT_H_

#include "content/common/content_export.h"

namespace content {
class BrowserContext;
}

namespace xrio {

// Marks a BrowserContext as a Session's while Chrome constructs it, before
// anything that reads the mark exists: the off-the-record profile Chrome
// creates for DevTools, which is how Target.createBrowserContext and
// Xrio.createSessionContext both make a Session's.
CONTENT_EXPORT void MarkSessionContext(content::BrowserContext& context);

// Whether a BrowserContext is a Session's. It is off the record and keeps
// nothing once the Session ends, as incognito does, but must look like a
// regular profile to its pages, so the incognito branches a page can observe
// check it to answer as a regular profile does. It reads only the
// BrowserContext, so content and the components below Chrome's profiles can
// ask too.
CONTENT_EXPORT bool IsSessionContext(const content::BrowserContext& context);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_H_

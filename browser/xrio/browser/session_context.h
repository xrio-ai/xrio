// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_CONTEXT_H_
#define XRIO_BROWSER_SESSION_CONTEXT_H_

namespace content {
class BrowserContext;
}

namespace xrio {

// Whether a BrowserContext is a Session's: an off-the-record profile created
// over DevTools. It keeps nothing once the Session ends, as incognito does,
// but must look like a regular profile to its pages, so Chrome's incognito
// branches that a page can observe check it to answer as a regular profile
// does.
bool IsSessionContext(content::BrowserContext& context);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_H_

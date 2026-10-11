// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context.h"

#include "chrome/browser/profiles/profile.h"

namespace xrio {

bool IsSessionContext(content::BrowserContext& context) {
  return Profile::FromBrowserContext(&context)->IsDevToolsOTRProfile();
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context.h"

#include <memory>

#include "base/supports_user_data.h"
#include "content/public/browser/browser_context.h"

namespace xrio {

namespace {

// Its address is the key of the mark among the BrowserContext's user data.
constexpr char kSessionContextKey[] = "xrio::SessionContext";

}  // namespace

void MarkSessionContext(content::BrowserContext& context) {
  context.SetUserData(kSessionContextKey,
                      std::make_unique<base::SupportsUserData::Data>());
}

bool IsSessionContext(const content::BrowserContext& context) {
  return context.GetUserData(kSessionContextKey) != nullptr;
}

}  // namespace xrio

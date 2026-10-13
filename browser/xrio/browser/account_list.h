// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_ACCOUNT_LIST_H_
#define XRIO_BROWSER_ACCOUNT_LIST_H_

#include "base/functional/callback_forward.h"
#include "services/network/public/cpp/resource_request.h"

class GURL;

namespace network::mojom {
class CookieManager;
}  // namespace network::mojom

namespace xrio {

// The account-list request that GaiaAuthFetcher::StartListAccounts sends to
// `url`, in the fields that select its cookies: a credentialed POST that the
// browser makes as the account origin's own site, with no initiator.
network::ResourceRequest AccountListRequest(const GURL& url);

// Calls `callback` with whether `cookie_manager` holds a cookie that the
// network service would attach to `request`, whose credentials mode must be
// include. The cookies are those URLRequestHttpJob asks the cookie store for:
// those of the request's URL, HttpOnly ones included, in the SameSite context
// of its site for cookies and initiator, from the partition of its isolation.
// Cookie settings are not applied, so a cookie they would block still counts.
// A cookie manager that drops the question, as a disconnected one does,
// counts as holding one, so that the caller sends the request, as Chromium
// does.
void CarriesCookies(network::mojom::CookieManager& cookie_manager,
                    const network::ResourceRequest& request,
                    base::OnceCallback<void(bool)> callback);

}  // namespace xrio

#endif  // XRIO_BROWSER_ACCOUNT_LIST_H_

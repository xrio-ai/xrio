// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/answered_redirect.h"

#include "net/url_request/url_request.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/mojom/fetch_api.mojom.h"
#include "xrio/net/answered_redirect.h"

namespace xrio {

void GiveAnsweredRedirect(const network::ResourceRequest& request,
                          net::URLRequest& url_request) {
  if (!request.trusted_params ||
      request.mode != network::mojom::RequestMode::kNavigate) {
    return;
  }
  const network::ResourceRequest::TrustedParams& trusted =
      *request.trusted_params;
  if (!trusted.answered_redirect_from || !trusted.answered_redirect_to) {
    return;
  }
  SetAnsweredRedirect(url_request, *trusted.answered_redirect_from,
                      *trusted.answered_redirect_to);
}

}  // namespace xrio

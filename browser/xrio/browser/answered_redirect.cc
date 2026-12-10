// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/answered_redirect.h"

#include "services/network/public/cpp/resource_request.h"
#include "url/gurl.h"

namespace xrio {

void GiveAnsweredRedirect(const GURL& from,
                          const GURL& to,
                          network::ResourceRequest& request) {
  if (!request.trusted_params) {
    return;
  }
  request.trusted_params->answered_redirect_from = from;
  request.trusted_params->answered_redirect_to = to;
}

void FollowedRedirect(network::ResourceRequest& request) {
  if (!request.trusted_params) {
    return;
  }
  request.trusted_params->answered_redirect_from.reset();
  request.trusted_params->answered_redirect_to.reset();
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/proxy_lookup.h"

#include "net/base/net_errors.h"
#include "net/proxy_resolution/proxy_info.h"

namespace xrio {

bool ShouldTreatAsProxied(int net_error,
                             const std::optional<net::ProxyInfo>& proxy_info,
                             ProxyLookupFailurePolicy failure_policy) {
  if (failure_policy == ProxyLookupFailurePolicy::kReject &&
      (net_error != net::OK || !proxy_info.has_value())) {
    return true;
  }
  return proxy_info.has_value() && !proxy_info->is_direct();
}

}  // namespace xrio

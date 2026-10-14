// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_PROXY_LOOKUP_H_
#define XRIO_BROWSER_PROXY_LOOKUP_H_

#include <optional>

namespace net {
class ProxyInfo;
}  // namespace net

namespace xrio {

// Preconnect retains its existing fallback, except in a Session, whose names
// go only to its proxy. Isolated prefetch must establish a DIRECT result
// because its network context does not inherit the page's proxy.
enum class ProxyLookupFailurePolicy { kAllowDirect, kReject };

// Treats an unresolved lookup as proxied under kReject. The prefetch
// eligibility check reuses its existing-proxy rejection status for both
// confirmed proxies and unresolved lookups.
bool ShouldTreatAsProxied(int net_error,
                             const std::optional<net::ProxyInfo>& proxy_info,
                             ProxyLookupFailurePolicy failure_policy);

}  // namespace xrio

#endif  // XRIO_BROWSER_PROXY_LOOKUP_H_

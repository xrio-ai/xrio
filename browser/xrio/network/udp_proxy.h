// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_NETWORK_UDP_PROXY_H_
#define XRIO_NETWORK_UDP_PROXY_H_

#include <optional>

#include "net/base/ip_endpoint.h"
#include "net/proxy_resolution/proxy_config.h"

namespace net {
class ProxyInfo;
}

class GURL;

namespace xrio {

// The URL whose proxy a frame's UDP association goes to: any that the
// context's proxy rules send through the proxy. Nothing is sent to it.
GURL UdpAssociationUrl();

// The address of the proxy a frame's UDP association goes through, when the
// resolution of UdpAssociationUrl() chose one it can use: a single HTTP proxy,
// which speaks HTTP/1.1 to the browser, given by its IP address, so that
// nothing is looked up to reach it, and with nothing after it to fall back
// to, since a fallback would take the association where the socket cannot
// follow. Nullopt for a direct connection, an empty list, a list of more than
// one, or any other proxy.
std::optional<net::IPEndPoint> UdpProxyOf(const net::ProxyInfo& info);

// Whether a context with these proxy rules can carry its frames' UDP, as
// UdpProxyOf() judges the proxy they choose for the association.
bool ProxyRulesCarryUdp(const net::ProxyConfig::ProxyRules& rules);

}  // namespace xrio

#endif  // XRIO_NETWORK_UDP_PROXY_H_

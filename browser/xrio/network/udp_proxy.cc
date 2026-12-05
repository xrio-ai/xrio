// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/udp_proxy.h"

#include "net/base/host_port_pair.h"
#include "net/base/ip_address.h"
#include "net/base/proxy_chain.h"
#include "net/base/proxy_server.h"
#include "net/proxy_resolution/proxy_info.h"
#include "net/proxy_resolution/proxy_list.h"
#include "url/gurl.h"

namespace xrio {

GURL UdpAssociationUrl() {
  return GURL("https://udp-association.invalid/");
}

std::optional<net::IPEndPoint> UdpProxyOf(const net::ProxyInfo& info) {
  // Exactly one chain: a proxyServer of nothing parseable leaves none, and
  // proxy_chain() CHECKs that there is one; a second is a fallback, which
  // the resolution service turns to once the first is marked bad.
  if (info.proxy_list().size() != 1 || info.is_direct()) {
    return std::nullopt;
  }
  const net::ProxyChain& chain = info.proxy_chain();
  if (!chain.is_single_proxy() || !chain.First().is_http()) {
    return std::nullopt;
  }
  const net::HostPortPair& proxy = chain.First().host_port_pair();
  net::IPAddress address;
  if (!address.AssignFromIPLiteral(proxy.host())) {
    return std::nullopt;
  }
  return net::IPEndPoint(address, proxy.port());
}

bool ProxyRulesCarryUdp(const net::ProxyConfig::ProxyRules& rules) {
  net::ProxyInfo info;
  rules.Apply(UdpAssociationUrl(), &info);
  return UdpProxyOf(info).has_value();
}

}  // namespace xrio

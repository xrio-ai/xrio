// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/udp_proxy.h"

#include "net/base/ip_address.h"
#include "net/base/proxy_chain.h"
#include "net/base/proxy_server.h"
#include "net/proxy_resolution/proxy_info.h"
#include "url/gurl.h"

namespace xrio {

GURL UdpAssociationUrl() {
  return GURL("https://udp-association.invalid/");
}

std::optional<net::HostPortPair> UdpProxyOf(const net::ProxyInfo& info) {
  if (info.is_empty() || info.is_direct()) {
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
  return proxy;
}

bool ProxyRulesCarryUdp(const net::ProxyConfig::ProxyRules& rules) {
  net::ProxyInfo info;
  rules.Apply(UdpAssociationUrl(), &info);
  return UdpProxyOf(info).has_value();
}

}  // namespace xrio

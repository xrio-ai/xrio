// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_NAME_REFUSING_DNS_RESOLVER_H_
#define XRIO_RENDERER_NAME_REFUSING_DNS_RESOLVER_H_

#include <memory>

#include "third_party/webrtc/api/async_dns_resolver.h"

namespace xrio {

// Makes WebRTC resolvers that resolve no name and ask no resolver. Each fails
// as a name with no address does, on the sequence that started it, once that
// call has returned. WebRTC drops a remote candidate whose name fails, so a
// peer connection given this factory resolves no remote candidate's name.
std::unique_ptr<webrtc::AsyncDnsResolverFactoryInterface>
CreateNameRefusingDnsResolverFactory();

}  // namespace xrio

#endif  // XRIO_RENDERER_NAME_REFUSING_DNS_RESOLVER_H_

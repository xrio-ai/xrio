// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_NETWORK_PROXIED_NAME_RESOLVER_H_
#define XRIO_NETWORK_PROXIED_NAME_RESOLVER_H_

#include <memory>
#include <optional>
#include <set>
#include <string>

#include "base/containers/unique_ptr_adapters.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/types/pass_key.h"
#include "net/base/address_family.h"
#include "net/base/ip_address.h"
#include "net/base/network_anonymization_key.h"
#include "url/gurl.h"

namespace net {
class URLRequestContext;
}

namespace xrio {

// The URL of a name request for `host_name`: a plain-HTTP request to a
// reserved `.invalid` host, which no proxy but the Engine's Relay answers.
GURL NameRequestUrl(const std::string& host_name);

// The header that marks a request as a name request. Pages may set no
// `Proxy-` header, so the Relay knows that only the browser sent it.
inline constexpr char kNameRequestHeader[] = "Proxy-Name-Request";

// Resolves the names a frame's WebRTC asks for, for a frame whose WebRTC
// policy keeps its traffic inside the proxy. Through a network context with
// a proxy, each name goes to that proxy as a name request; the Engine's Relay
// answers it by the Session's Route. A context with no proxy resolves on the
// machine, as Chrome does. Nothing falls back to the machine: a proxy that
// does not answer, or answers otherwise, gives no addresses.
class ProxiedNameResolver {
 public:
  using Callback = base::OnceCallback<void(const net::IPAddressList&)>;
  // Resolves on the machine, as the network service does without a proxy.
  using MachineResolver =
      base::RepeatingCallback<void(const std::string& host_name,
                                   std::optional<net::AddressFamily> family,
                                   bool enable_mdns,
                                   Callback callback)>;

  // `network_anonymization_key` is the frame's: the name requests are keyed
  // with it, as the frame's other WebRTC lookups and sockets are.
  ProxiedNameResolver(
      net::URLRequestContext& context,
      const net::NetworkAnonymizationKey& network_anonymization_key,
      MachineResolver machine_resolver);
  ProxiedNameResolver(const ProxiedNameResolver&) = delete;
  ProxiedNameResolver& operator=(const ProxiedNameResolver&) = delete;
  // Drops every request still open: none of their callbacks runs.
  ~ProxiedNameResolver();

  // Resolves `host_name` to addresses of `family`, or of either family when
  // it is unset or unspecified, and runs `callback` with them later, never
  // inside this call.
  // `enable_mdns` is passed on to the machine resolver.
  void Resolve(const std::string& host_name,
               std::optional<net::AddressFamily> family,
               bool enable_mdns,
               Callback callback);

  // The requests still open, so that the caller can bound them with its own
  // lookups on the machine.
  size_t open_requests() const { return requests_.size(); }

  class Request;
  // Called by a request once it has run its callback; destroys it.
  void Finish(base::PassKey<Request>, Request* request);

 private:
  const raw_ref<net::URLRequestContext> context_;
  const net::NetworkAnonymizationKey network_anonymization_key_;
  MachineResolver machine_resolver_;
  std::set<std::unique_ptr<Request>, base::UniquePtrComparator> requests_;
};

}  // namespace xrio

#endif  // XRIO_NETWORK_PROXIED_NAME_RESOLVER_H_

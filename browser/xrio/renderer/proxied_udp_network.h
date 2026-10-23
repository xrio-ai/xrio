// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_PROXIED_UDP_NETWORK_H_
#define XRIO_RENDERER_PROXIED_UDP_NETWORK_H_

#include <map>
#include <memory>
#include <string>
#include <vector>

#include "base/memory/ref_counted.h"
#include "base/sequence_checker.h"
#include "third_party/webrtc/rtc_base/ip_address.h"
#include "third_party/webrtc/rtc_base/mdns_responder_interface.h"
#include "third_party/webrtc/rtc_base/network.h"

namespace xrio {

// Names a window's host candidates as Chrome's mDNS responder does, a
// `<uuid>.local` name for each address, the same one while any of the
// window's peer connections holds it, and registers the names nowhere: no
// socket opens, and nothing on the machine's network can resolve them. For
// the peer connections whose context's proxy carries UDP, whose host
// candidates must not reveal the machine. Created on any sequence, and used
// on WebRTC's network thread alone.
class NameOnlyMdnsResponder final
    : public webrtc::MdnsResponderInterface,
      public base::RefCountedThreadSafe<NameOnlyMdnsResponder> {
 public:
  NameOnlyMdnsResponder();
  NameOnlyMdnsResponder(const NameOnlyMdnsResponder&) = delete;
  NameOnlyMdnsResponder& operator=(const NameOnlyMdnsResponder&) = delete;

  // webrtc::MdnsResponderInterface. Each answers from a task of its own on
  // the calling sequence, as Chrome's responder answers across processes.
  void CreateNameForAddress(const webrtc::IPAddress& address,
                            NameCreatedCallback callback) override;
  void RemoveNameForAddress(const webrtc::IPAddress& address,
                            NameRemovedCallback callback) override;

 private:
  friend class base::RefCountedThreadSafe<NameOnlyMdnsResponder>;
  ~NameOnlyMdnsResponder() override;

  struct Name {
    std::string name;
    int holders = 0;
  };
  std::map<webrtc::IPAddress, Name> names_;
  SEQUENCE_CHECKER(sequence_checker_);
};

// The network manager of a peer connection under a WebRTC IP handling
// policy without non-proxied UDP whose context's proxy carries UDP, around
// `blocked`, the one Chromium gives such a peer connection, which lists no
// network of the machine's. WebRTC then gathers on the IPv4 any-address
// network alone, as Chrome does for a page without camera or microphone
// permission, with its host candidate's address the loopback one, which
// `responder` names: the candidate holds no address of the machine's. No
// IPv6 network is used, since the proxy's exit may have none.
std::unique_ptr<webrtc::NetworkManager> CreateProxiedUdpNetworkManager(
    std::unique_ptr<webrtc::NetworkManager> blocked,
    scoped_refptr<NameOnlyMdnsResponder> responder);

}  // namespace xrio

#endif  // XRIO_RENDERER_PROXIED_UDP_NETWORK_H_

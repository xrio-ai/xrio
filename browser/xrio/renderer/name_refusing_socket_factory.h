// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_NAME_REFUSING_SOCKET_FACTORY_H_
#define XRIO_RENDERER_NAME_REFUSING_SOCKET_FACTORY_H_

#include <memory>

#include "third_party/webrtc/api/packet_socket_factory.h"

namespace xrio {

// Makes a WebRTC packet socket factory that opens every socket with `sockets`
// and resolves no name. Its resolvers ask no resolver: each fails as a name
// with no address does, on the sequence that started it, once that call has
// returned. WebRTC then reaches a TCP or TLS TURN server given by name by that
// name, which the network service hands to the proxy, instead of looking it
// up. `sockets` must outlive the factory.
std::unique_ptr<webrtc::PacketSocketFactory>
CreateNameRefusingPacketSocketFactory(webrtc::PacketSocketFactory& sockets);

}  // namespace xrio

#endif  // XRIO_RENDERER_NAME_REFUSING_SOCKET_FACTORY_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_NETWORK_PROXIED_DATAGRAM_SOCKET_H_
#define XRIO_NETWORK_PROXIED_DATAGRAM_SOCKET_H_

#include <stdint.h>

#include <memory>
#include <string>
#include <vector>

#include "base/containers/circular_deque.h"
#include "base/containers/span.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "net/base/completion_once_callback.h"
#include "net/base/ip_endpoint.h"
#include "net/base/network_anonymization_key.h"
#include "net/log/net_log_with_source.h"
#include "net/proxy_resolution/proxy_info.h"
#include "net/socket/datagram_server_socket.h"

namespace net {
class DrainableIOBuffer;
class IOBuffer;
class IOBufferWithSize;
class NetLog;
class ProxyResolutionRequest;
class StreamSocket;
class URLRequestContext;
}  // namespace net

namespace xrio {

// A datagram of a UDP association: its peer, where it goes or where it came
// from, and its payload.
struct AssociationDatagram {
  friend bool operator==(const AssociationDatagram&,
                         const AssociationDatagram&) = default;

  net::IPEndPoint peer;
  std::vector<uint8_t> payload;
};

// The capsule (RFC 9297) that carries `payload` for or from `peer` in the
// client's uncompressed context of bound UDP proxying
// (draft-ietf-masque-connect-udp-listen-16): the context, the peer's IP
// version, address and port, then the payload.
std::string EncodeDatagramCapsule(const net::IPEndPoint& peer,
                                  base::span<const uint8_t> payload);

// Reads what a UDP association's proxy sends after its answer, in chunks of
// any size: the datagrams of the client's uncompressed context, skipping
// any other capsule, until the proxy closes that context or sends what no
// capsule is.
class AssociationReader {
 public:
  enum class State { kOpen, kClosed, kMalformed };

  AssociationReader();
  AssociationReader(const AssociationReader&) = delete;
  AssociationReader& operator=(const AssociationReader&) = delete;
  ~AssociationReader();

  // Takes the next chunk and appends each whole datagram it completes to
  // `datagrams`. Returns the association's state, which stays as it is once
  // it is not open.
  State Append(base::span<const uint8_t> chunk,
               std::vector<AssociationDatagram>& datagrams);

 private:
  State state_ = State::kOpen;
  // What the chunks hold that is not yet a whole capsule.
  std::vector<uint8_t> unparsed_;
};

// A UDP socket of a frame's WebRTC whose datagrams go through the frame's
// network context's proxy, never out of the machine, for a frame whose WebRTC
// policy keeps its traffic inside the proxy. It is a UDP association: one
// connection to the proxy, upgraded to bound UDP proxying (RFC 9298's
// connect-udp over HTTP/1.1, with Connect-UDP-Bind), which carries every
// datagram with its peer's address and port in one uncompressed context.
// Listening opens nothing on the machine's network: the association opens
// afterwards, and what is sent before it opens waits for it, as far as a
// datagram socket's buffer would hold. A context without a proxy, a proxy
// that is not given by its address, and one that does not grant the
// association fail the socket, so nothing is ever sent from the machine.
class ProxiedDatagramSocket final : public net::DatagramServerSocket {
 public:
  // `network_anonymization_key` is the frame's, which the proxy's lookup is
  // keyed with, as the frame's other WebRTC sockets are.
  ProxiedDatagramSocket(
      net::URLRequestContext& context,
      const net::NetworkAnonymizationKey& network_anonymization_key,
      net::NetLog* net_log);
  ProxiedDatagramSocket(const ProxiedDatagramSocket&) = delete;
  ProxiedDatagramSocket& operator=(const ProxiedDatagramSocket&) = delete;
  // Runs no callback still waiting.
  ~ProxiedDatagramSocket() override;

  // net::DatagramServerSocket. `Listen` takes only the any address, of
  // either family: the socket is on no network of the machine's. Without a
  // port, it picks one where the ephemeral ports of every common system
  // overlap, from 49152 to 60999; WebRTC shows it in its host candidate.
  int Listen(const net::IPEndPoint& address) override;
  int RecvFrom(net::IOBuffer* buffer,
               int length,
               net::IPEndPoint* address,
               net::CompletionOnceCallback callback) override;
  int SendTo(net::IOBuffer* buffer,
             int length,
             const net::IPEndPoint& address,
             net::CompletionOnceCallback callback) override;
  int SetReceiveBufferSize(int32_t size) override;
  int SetSendBufferSize(int32_t size) override;
  void AllowAddressReuse() override;
  void AllowBroadcast() override;
  void AllowAddressSharingForMulticast() override;
  int JoinGroup(const net::IPAddress& group_address) const override;
  int LeaveGroup(const net::IPAddress& group_address) const override;
  int SetMulticastInterface(uint32_t interface_index) override;
  int SetMulticastTimeToLive(int time_to_live) override;
  int SetMulticastLoopbackMode(bool loopback) override;
  int SetDiffServCodePoint(net::DiffServCodePoint dscp) override;
  void DetachFromThread() override;
  void Close() override;
  int GetPeerAddress(net::IPEndPoint* address) const override;
  int GetLocalAddress(net::IPEndPoint* address) const override;
  void UseNonBlockingIO() override;
  int SetDoNotFragment() override;
  int SetRecvTos() override;
  int SetTos(net::DiffServCodePoint dscp, net::EcnCodePoint ecn) override;
  void SetMsgConfirm(bool confirm) override;
  const net::NetLogWithSource& NetLog() const override;
  net::DscpAndEcn GetLastTos() const override;

 private:
  enum class State { kNew, kOpening, kOpen, kClosed };

  void Start();
  void OnProxyResolved(int result);
  void Connect(int result);
  void OnConnected(int result);
  // Reads until a read waits, and again whenever one that waited completes.
  void Read();
  void OnReadCompleted(int result);
  // Takes what one read gave.
  void OnRead(int result);
  // Reads the proxy's answer from `head_`, once it is whole.
  void ReadAnswer();
  // Reads the capsules in what the proxy sent after its answer.
  void ReadCapsules(base::span<const uint8_t> bytes);
  void Queue(const AssociationDatagram& datagram);
  void Flush();
  void Write();
  void OnWritten(int result);
  // Completes a waiting RecvFrom from a task of its own, never from within
  // the socket's own calls, which the caller may answer by destroying it.
  void DeliverLater();
  void Deliver();
  // Takes the first datagram received into `buffer`, its peer into `address`.
  int TakeReceived(net::IOBuffer& buffer, int length, net::IPEndPoint& address);
  // Ends the association with `error`, which every later call returns.
  void Fail(int error);

  State state_ = State::kNew;
  int error_ = 0;
  const raw_ref<net::URLRequestContext> context_;
  const net::NetworkAnonymizationKey network_anonymization_key_;
  const net::NetLogWithSource net_log_;
  net::IPEndPoint local_address_;
  net::ProxyInfo proxy_info_;
  std::unique_ptr<net::ProxyResolutionRequest> proxy_request_;
  std::unique_ptr<net::StreamSocket> connection_;
  scoped_refptr<net::IOBufferWithSize> read_buffer_;
  // The proxy's answer, while it is read.
  std::string head_;
  AssociationReader reader_;
  // What is sent before the association opens.
  std::vector<AssociationDatagram> waiting_;
  // What is to be written once the write in progress is done.
  std::string unsent_;
  scoped_refptr<net::DrainableIOBuffer> writing_;
  base::circular_deque<AssociationDatagram> received_;
  scoped_refptr<net::IOBuffer> receive_buffer_;
  int receive_length_ = 0;
  raw_ptr<net::IPEndPoint> receive_address_ = nullptr;
  net::CompletionOnceCallback receive_callback_;
  bool delivery_posted_ = false;

  SEQUENCE_CHECKER(sequence_checker_);
  base::WeakPtrFactory<ProxiedDatagramSocket> weak_factory_{this};
};

}  // namespace xrio

#endif  // XRIO_NETWORK_PROXIED_DATAGRAM_SOCKET_H_

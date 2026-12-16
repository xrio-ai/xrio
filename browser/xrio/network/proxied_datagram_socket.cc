// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/proxied_datagram_socket.h"

#include <algorithm>
#include <optional>
#include <string_view>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/rand_util.h"
#include "base/strings/strcat.h"
#include "base/task/sequenced_task_runner.h"
#include "net/base/address_list.h"
#include "net/base/host_port_pair.h"
#include "net/base/io_buffer.h"
#include "net/base/ip_address.h"
#include "net/base/net_errors.h"
#include "net/base/network_handle.h"
#include "net/base/proxy_chain.h"
#include "net/base/proxy_server.h"
#include "net/http/http_network_session.h"
#include "net/http/http_response_headers.h"
#include "net/proxy_resolution/proxy_resolution_request.h"
#include "net/proxy_resolution/proxy_resolution_service.h"
#include "net/socket/client_socket_factory.h"
#include "net/socket/stream_socket.h"
#include "net/socket/transport_client_socket.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "net/url_request/url_request_context.h"
#include "url/gurl.h"
#include "xrio/network/udp_proxy.h"

namespace xrio {

namespace {

// Where the ephemeral ports of Linux, Windows and macOS overlap.
constexpr int kFirstPort = 49152;
constexpr int kLastPort = 60999;

// The client's only context, uncompressed: every datagram names its peer.
constexpr uint64_t kContext = 2;

// The capsules of RFC 9297 and of the bound form
// (draft-ietf-masque-connect-udp-listen-16).
constexpr uint64_t kDatagramCapsule = 0x00;
constexpr uint64_t kCompressionAssign = 0x11;
constexpr uint64_t kCompressionClose = 0x13;

// The longest UDP payload over IPv4, and a capsule that carries it.
constexpr size_t kMaxPayload = 65'507;
constexpr size_t kMaxCapsule = 8 + 1 + 16 + 2 + kMaxPayload;
// An answer far longer than the Relay's.
constexpr size_t kMaxAnswerBytes = 16 * 1024;
constexpr int kReadBytes = 64 * 1024;
// What waits, as a datagram socket's buffers would hold it, beyond which
// UDP drops it.
constexpr size_t kMaxWaiting = 64;
constexpr size_t kMaxUnsent = 1024 * 1024;
constexpr size_t kMaxReceived = 1024;

// The errors a UDP socket reports for one datagram and goes on from, which
// WebRTC's reader of a socket takes as such and reads again at once.
// An association's end is no such error, whatever ended it: a reset of its
// connection, as from a proxy that refuses it, ends it for good, and a
// reader told of a reset again and again, with no wait between, reads
// forever on the network service's thread, which then loads no page.
bool IsDatagramError(int error) {
  return error == net::ERR_ADDRESS_UNREACHABLE ||
         error == net::ERR_ADDRESS_INVALID || error == net::ERR_ACCESS_DENIED ||
         error == net::ERR_CONNECTION_RESET ||
         error == net::ERR_OUT_OF_MEMORY ||
         error == net::ERR_INTERNET_DISCONNECTED;
}

constexpr net::NetworkTrafficAnnotationTag kTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("xrio_webrtc_udp_association", R"(
      semantics {
        sender: "WebRTC"
        description:
          "Carries a page's WebRTC UDP datagrams through the page's proxy, as "
          "bound UDP proxying, where the page's WebRTC IP handling policy "
          "keeps its traffic inside the proxy and the proxy carries UDP, so "
          "that nothing is sent from the machine."
        trigger:
          "A page's peer connection gathers or sends UDP, under a WebRTC IP "
          "handling policy without non-proxied UDP."
        data: "The page's WebRTC datagrams, with their peers' addresses."
        destination: PROXY
        user_data {
          type: OTHER
        }
        last_reviewed: "2026-10-23"
      }
      policy {
        cookies_allowed: NO
        setting: "None."
        policy_exception_justification: "The page's own WebRTC traffic."
      })");

void AppendVarint(std::string& out, uint64_t value) {
  if (value < 0x40) {
    out.push_back(static_cast<char>(value));
    return;
  }
  const int length = value < 0x4000 ? 2 : value < 0x40000000 ? 4 : 8;
  const uint8_t prefix = length == 2 ? 0x40 : length == 4 ? 0x80 : 0xc0;
  for (int index = length - 1; index >= 0; --index) {
    uint8_t byte = static_cast<uint8_t>(value >> (8 * index));
    if (index == length - 1) {
      byte |= prefix;
    }
    out.push_back(static_cast<char>(byte));
  }
}

// Reads a variable-length integer (RFC 9000, section 16) at `*at`, moving
// past it, or returns nothing while the bytes do not hold all of it.
std::optional<uint64_t> ReadVarint(base::span<const uint8_t> bytes,
                                   size_t* at) {
  if (*at >= bytes.size()) {
    return std::nullopt;
  }
  const size_t length = size_t{1} << (bytes[*at] >> 6);
  if (bytes.size() - *at < length) {
    return std::nullopt;
  }
  uint64_t value = bytes[*at] & 0x3f;
  for (size_t index = 1; index < length; ++index) {
    value = (value << 8) | bytes[*at + index];
  }
  *at += length;
  return value;
}

// The capsule of `type` holding `value`.
std::string Capsule(uint64_t type, std::string_view value) {
  std::string capsule;
  AppendVarint(capsule, type);
  AppendVarint(capsule, value.size());
  capsule.append(value);
  return capsule;
}

}  // namespace

std::string EncodeDatagramCapsule(const net::IPEndPoint& peer,
                                  base::span<const uint8_t> payload) {
  std::string value;
  AppendVarint(value, kContext);
  value.push_back(peer.address().IsIPv4() ? 4 : 6);
  const auto address = peer.address().bytes();
  value.append(address.begin(), address.end());
  value.push_back(static_cast<char>(peer.port() >> 8));
  value.push_back(static_cast<char>(peer.port() & 0xff));
  value.append(payload.begin(), payload.end());
  return Capsule(kDatagramCapsule, value);
}

AssociationReader::AssociationReader() = default;

AssociationReader::~AssociationReader() = default;

AssociationReader::State AssociationReader::Append(
    base::span<const uint8_t> chunk,
    std::vector<AssociationDatagram>& datagrams) {
  if (state_ != State::kOpen) {
    return state_;
  }
  unparsed_.insert(unparsed_.end(), chunk.begin(), chunk.end());
  size_t consumed = 0;
  for (;;) {
    size_t at = consumed;
    const auto type = ReadVarint(unparsed_, &at);
    const auto length = type ? ReadVarint(unparsed_, &at) : std::nullopt;
    if (!length) {
      break;
    }
    if (*length > kMaxCapsule) {
      state_ = State::kMalformed;
      break;
    }
    if (unparsed_.size() - at < *length) {
      break;
    }
    const auto value = base::span(unparsed_).subspan(at, *length);
    consumed = at + *length;
    size_t in = 0;
    const auto context = ReadVarint(value, &in);
    if (*type == kCompressionClose && context == kContext) {
      // The proxy ended the association's context.
      state_ = State::kClosed;
      break;
    }
    if (*type != kDatagramCapsule || context != kContext || in >= value.size()) {
      // An acknowledgement, another context's datagram, or a capsule this
      // reader does not use, which it skips (RFC 9297, section 3.2).
      continue;
    }
    const size_t address_length = value[in] == 4 ? 4 : value[in] == 6 ? 16 : 0;
    if (address_length == 0 || value.size() - in < 1 + address_length + 2) {
      continue;
    }
    const net::IPAddress address(value.subspan(in + 1, address_length));
    const size_t port_at = in + 1 + address_length;
    const uint16_t port =
        static_cast<uint16_t>((value[port_at] << 8) | value[port_at + 1]);
    const auto payload = value.subspan(port_at + 2);
    datagrams.push_back({net::IPEndPoint(address, port),
                         std::vector<uint8_t>(payload.begin(), payload.end())});
  }
  unparsed_.erase(unparsed_.begin(), unparsed_.begin() + consumed);
  return state_;
}

ProxiedDatagramSocket::ProxiedDatagramSocket(
    net::URLRequestContext& context,
    const net::NetworkAnonymizationKey& network_anonymization_key,
    net::NetLog* net_log)
    : context_(context),
      network_anonymization_key_(network_anonymization_key),
      net_log_(net::NetLogWithSource::Make(net_log,
                                           net::NetLogSourceType::UDP_SOCKET)) {
}

ProxiedDatagramSocket::~ProxiedDatagramSocket() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  Close();
}

int ProxiedDatagramSocket::Listen(const net::IPEndPoint& address) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (state_ != State::kNew) {
    return net::ERR_UNEXPECTED;
  }
  if (!address.address().IsZero()) {
    return net::ERR_ADDRESS_INVALID;
  }
  local_address_ = net::IPEndPoint(
      address.address(), address.port() != 0
                             ? address.port()
                             : static_cast<uint16_t>(
                                   base::RandIntInclusive(kFirstPort, kLastPort)));
  state_ = State::kOpening;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ProxiedDatagramSocket::Start,
                                weak_factory_.GetWeakPtr()));
  return net::OK;
}

void ProxiedDatagramSocket::Start() {
  if (state_ != State::kOpening) {
    return;
  }
  const int result = context_->proxy_resolution_service()->ResolveProxy(
      UdpAssociationUrl(), "GET", network_anonymization_key_,
      net::handles::kInvalidNetworkHandle, &proxy_info_,
      base::BindOnce(&ProxiedDatagramSocket::OnProxyResolved,
                     base::Unretained(this)),
      &proxy_request_, net_log_, net::DEFAULT_PRIORITY);
  if (result != net::ERR_IO_PENDING) {
    OnProxyResolved(result);
  }
}

void ProxiedDatagramSocket::OnProxyResolved(int result) {
  // Out of the resolution service's callback, which owns the request this
  // is about to drop.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ProxiedDatagramSocket::Connect,
                                weak_factory_.GetWeakPtr(), result));
}

void ProxiedDatagramSocket::Connect(int result) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (state_ != State::kOpening) {
    return;
  }
  proxy_request_.reset();
  if (result != net::OK) {
    return Fail(result);
  }
  // A context without a proxy is the machine's way out, which this socket
  // never takes. The Engine's Relay is always one UdpProxyOf() accepts: a
  // single HTTP proxy given by its address.
  const std::optional<net::IPEndPoint> proxy = UdpProxyOf(proxy_info_);
  if (!proxy) {
    return Fail(net::ERR_NO_SUPPORTED_PROXIES);
  }
  net::ClientSocketFactory* factory =
      context_->GetNetworkSessionContext()
          ? context_->GetNetworkSessionContext()->client_socket_factory.get()
          : nullptr;
  if (!factory) {
    factory = net::ClientSocketFactory::GetDefaultFactory();
  }
  connection_ = factory->CreateTransportClientSocket(
      net::AddressList(*proxy), net::handles::kInvalidNetworkHandle, nullptr,
      nullptr, net_log_.net_log(), net_log_.source());
  const int connected = connection_->Connect(base::BindOnce(
      &ProxiedDatagramSocket::OnConnected, base::Unretained(this)));
  if (connected != net::ERR_IO_PENDING) {
    OnConnected(connected);
  }
}

void ProxiedDatagramSocket::OnConnected(int result) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (result != net::OK) {
    return Fail(result);
  }
  const net::HostPortPair& proxy = proxy_info_.proxy_chain().First().host_port_pair();
  unsent_ = base::StrCat({"GET /.well-known/masque/udp/%2A/%2A/ HTTP/1.1\r\n",
                          "Host: ", proxy.ToString(), "\r\n",
                          "Connection: Upgrade\r\n",
                          "Upgrade: connect-udp\r\n",
                          "Capsule-Protocol: ?1\r\n",
                          "Connect-UDP-Bind: ?1\r\n\r\n"});
  read_buffer_ = base::MakeRefCounted<net::IOBufferWithSize>(kReadBytes);
  Flush();
  if (state_ == State::kOpening) {
    Read();
  }
}

void ProxiedDatagramSocket::Read() {
  while (state_ != State::kClosed) {
    const int result = connection_->Read(
        read_buffer_.get(), kReadBytes,
        base::BindOnce(&ProxiedDatagramSocket::OnReadCompleted,
                       base::Unretained(this)));
    if (result == net::ERR_IO_PENDING) {
      return;
    }
    OnRead(result);
  }
}

void ProxiedDatagramSocket::OnReadCompleted(int result) {
  OnRead(result);
  Read();
}

void ProxiedDatagramSocket::OnRead(int result) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (result <= 0) {
    return Fail(result == 0 ? net::ERR_CONNECTION_CLOSED : result);
  }
  const auto bytes = read_buffer_->first(static_cast<size_t>(result));
  if (state_ == State::kOpening) {
    head_.append(bytes.begin(), bytes.end());
    ReadAnswer();
  } else {
    ReadCapsules(bytes);
  }
}

void ProxiedDatagramSocket::ReadAnswer() {
  const size_t end = head_.find("\r\n\r\n");
  if (end == std::string::npos) {
    if (head_.size() > kMaxAnswerBytes) {
      Fail(net::ERR_RESPONSE_HEADERS_TOO_BIG);
    }
    return;
  }
  const auto headers = net::HttpResponseHeaders::TryToCreate(
      std::string_view(head_).substr(0, end + 4));
  if (!headers || headers->response_code() != 101 ||
      !headers->HasHeaderValue("upgrade", "connect-udp")) {
    return Fail(net::ERR_TUNNEL_CONNECTION_FAILED);
  }
  const std::vector<uint8_t> rest(head_.begin() + end + 4, head_.end());
  head_.clear();
  state_ = State::kOpen;
  std::string assignment;
  AppendVarint(assignment, kContext);
  assignment.push_back(0);
  unsent_.append(Capsule(kCompressionAssign, assignment));
  for (const AssociationDatagram& datagram : waiting_) {
    Queue(datagram);
  }
  waiting_.clear();
  Flush();
  if (state_ == State::kOpen) {
    ReadCapsules(rest);
  }
}

void ProxiedDatagramSocket::ReadCapsules(base::span<const uint8_t> bytes) {
  std::vector<AssociationDatagram> datagrams;
  const AssociationReader::State state = reader_.Append(bytes, datagrams);
  for (AssociationDatagram& datagram : datagrams) {
    if (received_.size() < kMaxReceived) {
      received_.push_back(std::move(datagram));
    }
  }
  if (state == AssociationReader::State::kClosed) {
    return Fail(net::ERR_CONNECTION_CLOSED);
  }
  if (state == AssociationReader::State::kMalformed) {
    return Fail(net::ERR_INVALID_RESPONSE);
  }
  DeliverLater();
}

int ProxiedDatagramSocket::RecvFrom(net::IOBuffer* buffer,
                                    int length,
                                    net::IPEndPoint* address,
                                    net::CompletionOnceCallback callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  DCHECK(!receive_callback_);
  if (!received_.empty()) {
    return TakeReceived(*buffer, length, *address);
  }
  if (state_ == State::kClosed) {
    return error_;
  }
  receive_buffer_ = buffer;
  receive_length_ = length;
  receive_address_ = address;
  receive_callback_ = std::move(callback);
  return net::ERR_IO_PENDING;
}

int ProxiedDatagramSocket::SendTo(net::IOBuffer* buffer,
                                  int length,
                                  const net::IPEndPoint& address,
                                  net::CompletionOnceCallback callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (state_ == State::kClosed) {
    return error_;
  }
  if (state_ == State::kNew) {
    return net::ERR_SOCKET_NOT_CONNECTED;
  }
  if (length < 0 || static_cast<size_t>(length) > kMaxPayload) {
    return net::ERR_MSG_TOO_BIG;
  }
  // A datagram is sent once it is queued, as one written to a socket's
  // buffer is, and dropped, as UDP drops it, when the queue is full.
  const auto payload = buffer->first(static_cast<size_t>(length));
  AssociationDatagram datagram{
      address, std::vector<uint8_t>(payload.begin(), payload.end())};
  if (state_ == State::kOpening) {
    if (waiting_.size() < kMaxWaiting) {
      waiting_.push_back(std::move(datagram));
    }
  } else {
    Queue(datagram);
    Flush();
  }
  return length;
}

void ProxiedDatagramSocket::Queue(const AssociationDatagram& datagram) {
  if (unsent_.size() < kMaxUnsent) {
    unsent_.append(EncodeDatagramCapsule(datagram.peer, datagram.payload));
  }
}

void ProxiedDatagramSocket::Flush() {
  if (writing_ || unsent_.empty() || !connection_) {
    return;
  }
  auto bytes = base::MakeRefCounted<net::StringIOBuffer>(std::move(unsent_));
  unsent_.clear();
  const size_t size = bytes->size();
  writing_ = base::MakeRefCounted<net::DrainableIOBuffer>(std::move(bytes), size);
  Write();
}

void ProxiedDatagramSocket::Write() {
  for (;;) {
    const int result = connection_->Write(
        writing_.get(), writing_->BytesRemaining(),
        base::BindOnce(&ProxiedDatagramSocket::OnWritten,
                       base::Unretained(this)),
        kTrafficAnnotation);
    if (result == net::ERR_IO_PENDING) {
      return;
    }
    if (result < 0) {
      return Fail(result);
    }
    writing_->DidConsume(result);
    if (writing_->BytesRemaining() == 0) {
      writing_ = nullptr;
      if (unsent_.empty()) {
        return;
      }
      auto bytes = base::MakeRefCounted<net::StringIOBuffer>(std::move(unsent_));
      unsent_.clear();
      const size_t size = bytes->size();
      writing_ =
          base::MakeRefCounted<net::DrainableIOBuffer>(std::move(bytes), size);
    }
  }
}

void ProxiedDatagramSocket::OnWritten(int result) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (result < 0) {
    return Fail(result);
  }
  writing_->DidConsume(result);
  if (writing_->BytesRemaining() > 0) {
    return Write();
  }
  writing_ = nullptr;
  Flush();
}

void ProxiedDatagramSocket::DeliverLater() {
  if (delivery_posted_ || !receive_callback_ ||
      (received_.empty() && state_ != State::kClosed)) {
    return;
  }
  delivery_posted_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ProxiedDatagramSocket::Deliver,
                                weak_factory_.GetWeakPtr()));
}

void ProxiedDatagramSocket::Deliver() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  delivery_posted_ = false;
  if (!receive_callback_ || (received_.empty() && state_ != State::kClosed)) {
    return;
  }
  const int result = received_.empty()
                         ? error_
                         : TakeReceived(*receive_buffer_, receive_length_,
                                        *receive_address_);
  receive_buffer_ = nullptr;
  receive_address_ = nullptr;
  std::move(receive_callback_).Run(result);
}

int ProxiedDatagramSocket::TakeReceived(net::IOBuffer& buffer,
                                        int length,
                                        net::IPEndPoint& address) {
  AssociationDatagram datagram = std::move(received_.front());
  received_.pop_front();
  const size_t copied =
      std::min(datagram.payload.size(), static_cast<size_t>(length));
  buffer.span().copy_prefix_from(base::span(datagram.payload).first(copied));
  address = datagram.peer;
  // As a UDP socket reports a datagram longer than the buffer.
  return copied < datagram.payload.size() ? net::ERR_MSG_TOO_BIG
                                          : static_cast<int>(copied);
}

void ProxiedDatagramSocket::Fail(int error) {
  if (state_ == State::kClosed) {
    return;
  }
  state_ = State::kClosed;
  // Reported as the association's end, never as one datagram's.
  error_ = IsDatagramError(error) ? net::ERR_CONNECTION_CLOSED : error;
  proxy_request_.reset();
  connection_.reset();
  writing_ = nullptr;
  unsent_.clear();
  waiting_.clear();
  DeliverLater();
}

void ProxiedDatagramSocket::Close() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // What is posted would go on opening the association, or deliver to a
  // caller that closed the socket.
  weak_factory_.InvalidateWeakPtrs();
  delivery_posted_ = false;
  receive_callback_.Reset();
  receive_buffer_ = nullptr;
  receive_address_ = nullptr;
  received_.clear();
  Fail(net::ERR_SOCKET_NOT_CONNECTED);
}

int ProxiedDatagramSocket::SetReceiveBufferSize(int32_t size) {
  return net::OK;
}

int ProxiedDatagramSocket::SetSendBufferSize(int32_t size) {
  return net::OK;
}

void ProxiedDatagramSocket::AllowAddressReuse() {}

void ProxiedDatagramSocket::AllowBroadcast() {}

void ProxiedDatagramSocket::AllowAddressSharingForMulticast() {}

int ProxiedDatagramSocket::JoinGroup(const net::IPAddress& group_address) const {
  return net::ERR_NOT_IMPLEMENTED;
}

int ProxiedDatagramSocket::LeaveGroup(const net::IPAddress& group_address) const {
  return net::ERR_NOT_IMPLEMENTED;
}

int ProxiedDatagramSocket::SetMulticastInterface(uint32_t interface_index) {
  return net::ERR_NOT_IMPLEMENTED;
}

int ProxiedDatagramSocket::SetMulticastTimeToLive(int time_to_live) {
  return net::ERR_NOT_IMPLEMENTED;
}

int ProxiedDatagramSocket::SetMulticastLoopbackMode(bool loopback) {
  return net::ERR_NOT_IMPLEMENTED;
}

int ProxiedDatagramSocket::SetDiffServCodePoint(net::DiffServCodePoint dscp) {
  return net::OK;
}

void ProxiedDatagramSocket::DetachFromThread() {
  DETACH_FROM_SEQUENCE(sequence_checker_);
}

int ProxiedDatagramSocket::GetPeerAddress(net::IPEndPoint* address) const {
  return net::ERR_SOCKET_NOT_CONNECTED;
}

int ProxiedDatagramSocket::GetLocalAddress(net::IPEndPoint* address) const {
  if (state_ == State::kNew) {
    return net::ERR_SOCKET_NOT_CONNECTED;
  }
  *address = local_address_;
  return net::OK;
}

void ProxiedDatagramSocket::UseNonBlockingIO() {}

int ProxiedDatagramSocket::SetDoNotFragment() {
  return net::OK;
}

int ProxiedDatagramSocket::SetRecvTos() {
  return net::OK;
}

int ProxiedDatagramSocket::SetTos(net::DiffServCodePoint dscp,
                                  net::EcnCodePoint ecn) {
  return net::OK;
}

void ProxiedDatagramSocket::SetMsgConfirm(bool confirm) {}

const net::NetLogWithSource& ProxiedDatagramSocket::NetLog() const {
  return net_log_;
}

net::DscpAndEcn ProxiedDatagramSocket::GetLastTos() const {
  return {net::DSCP_DEFAULT, net::ECN_DEFAULT};
}

}  // namespace xrio

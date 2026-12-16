// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/proxied_datagram_socket.h"

#include <array>
#include <memory>
#include <optional>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/run_loop.h"
#include "base/strings/string_number_conversions.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "net/base/io_buffer.h"
#include "net/base/ip_address.h"
#include "net/base/ip_endpoint.h"
#include "net/base/net_errors.h"
#include "net/base/network_anonymization_key.h"
#include "net/base/schemeful_site.h"
#include "net/log/net_log_source.h"
#include "net/proxy_resolution/configured_proxy_resolution_service.h"
#include "net/socket/client_socket_factory.h"
#include "net/socket/datagram_client_socket.h"
#include "net/socket/socket_test_util.h"
#include "net/socket/ssl_client_socket.h"
#include "net/socket/stream_socket.h"
#include "net/socket/tcp_server_socket.h"
#include "net/traffic_annotation/network_traffic_annotation_test_helper.h"
#include "net/url_request/url_request_context.h"
#include "net/url_request/url_request_context_builder.h"
#include "net/url_request/url_request_test_util.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/fuzztest/src/fuzztest/fuzztest.h"
#include "url/gurl.h"

namespace xrio {
namespace {

void AppendVarint(std::string& out, uint64_t value) {
  // Every value these tests write is below 64.
  CHECK_LT(value, 64u);
  out.push_back(static_cast<char>(value));
}

std::string Capsule(uint64_t type, std::string_view value) {
  std::string capsule;
  AppendVarint(capsule, type);
  // Lengths below 64, or two-byte ones.
  if (value.size() < 64) {
    capsule.push_back(static_cast<char>(value.size()));
  } else {
    capsule.push_back(static_cast<char>(0x40 | (value.size() >> 8)));
    capsule.push_back(static_cast<char>(value.size() & 0xff));
  }
  capsule.append(value);
  return capsule;
}

net::IPEndPoint Peer() {
  return net::IPEndPoint(net::IPAddress(192, 0, 2, 1), 3478);
}

// A stand-in for the Engine's Relay, on the loopback: a proxy that answers
// an association's request with `status`, or never with 0, acknowledges the
// context it is assigned, answers each datagram of it with `echo:` and its
// payload from the same peer, and records the request's head and the
// capsules' types. With `close_context`, it closes the context once it has
// acknowledged it. Without `accept`, it listens and accepts nothing, as a
// relay whose accept completes only after the test has looked: a connection
// stays in the listen queue, unseen on the relay's side.
class FakeRelay {
 public:
  explicit FakeRelay(int status = 101,
                     bool close_context = false,
                     bool accept = true)
      : status_(status), close_context_(close_context) {
    server_ = std::make_unique<net::TCPServerSocket>(nullptr, net::NetLogSource());
    CHECK_EQ(server_->Listen(net::IPEndPoint(net::IPAddress::IPv4Localhost(), 0),
                             1, std::nullopt),
             net::OK);
    CHECK_EQ(server_->GetLocalAddress(&address_), net::OK);
    if (accept) {
      Accept();
    }
  }

  const net::IPEndPoint& address() const { return address_; }
  const std::string& request() const { return request_; }
  const std::vector<uint64_t>& capsules() const { return capsules_; }

  // Runs the loop until the request's head has arrived, or fails the test at
  // the run loop's timeout. The accept and the reads wait for the system's
  // I/O, which can complete after the loop has run out of posted tasks.
  void WaitForRequest() {
    if (!request_.empty()) {
      return;
    }
    base::RunLoop run_loop;
    request_read_ = run_loop.QuitClosure();
    run_loop.Run();
  }

 private:
  void Accept() {
    const int result = server_->Accept(
        &connection_,
        base::BindOnce(&FakeRelay::OnAccepted, base::Unretained(this)));
    if (result != net::ERR_IO_PENDING) {
      OnAccepted(result);
    }
  }

  void OnAccepted(int result) {
    CHECK_EQ(result, net::OK);
    buffer_ = base::MakeRefCounted<net::IOBufferWithSize>(4096);
    Read();
  }

  void Read() {
    for (;;) {
      const int result = connection_->Read(
          buffer_.get(), buffer_->size(),
          base::BindOnce(&FakeRelay::OnRead, base::Unretained(this)));
      if (result == net::ERR_IO_PENDING || !Take(result)) {
        return;
      }
    }
  }

  void OnRead(int result) {
    if (Take(result)) {
      Read();
    }
  }

  bool Take(int result) {
    if (result <= 0) {
      return false;
    }
    const auto bytes = buffer_->first(static_cast<size_t>(result));
    received_.append(bytes.begin(), bytes.end());
    if (request_.empty()) {
      const size_t end = received_.find("\r\n\r\n");
      if (end == std::string::npos) {
        return true;
      }
      request_ = received_.substr(0, end + 4);
      received_.erase(0, end + 4);
      if (request_read_) {
        std::move(request_read_).Run();
      }
      if (status_ == 0) {
        return true;
      }
      Send(status_ == 101 ? "HTTP/1.1 101 Switching Protocols\r\n"
                            "Connection: Upgrade\r\nUpgrade: connect-udp\r\n"
                            "Capsule-Protocol: ?1\r\nConnect-UDP-Bind: ?1\r\n\r\n"
                          : "HTTP/1.1 " + base::NumberToString(status_) +
                                " Refused\r\nContent-Length: 0\r\n\r\n");
    }
    // Capsules of one-byte types and one-byte lengths, as the socket sends
    // for the datagrams these tests send.
    while (received_.size() >= 2 &&
           received_.size() >= 2 + static_cast<uint8_t>(received_[1])) {
      const uint64_t type = static_cast<uint8_t>(received_[0]);
      const std::string value = received_.substr(2, static_cast<uint8_t>(received_[1]));
      received_.erase(0, 2 + value.size());
      capsules_.push_back(type);
      if (type == 0x11) {
        Send(Capsule(0x12, value.substr(0, 1)));
        if (close_context_) {
          Send(Capsule(0x13, value.substr(0, 1)));
        }
      } else if (type == 0x00) {
        // Context, IP version, four bytes of address and two of port, then
        // the payload.
        Send(Capsule(0x00, value.substr(0, 8) + "echo:" + value.substr(8)));
      }
    }
    return true;
  }

  void Send(const std::string& bytes) {
    auto buffer = base::MakeRefCounted<net::StringIOBuffer>(bytes);
    // Writes this small to the loopback finish at once.
    CHECK_EQ(connection_->Write(buffer.get(), buffer->size(), base::DoNothing(),
                                TRAFFIC_ANNOTATION_FOR_TESTS),
             static_cast<int>(bytes.size()));
  }

  const int status_;
  const bool close_context_;
  std::unique_ptr<net::TCPServerSocket> server_;
  std::unique_ptr<net::StreamSocket> connection_;
  scoped_refptr<net::IOBufferWithSize> buffer_;
  net::IPEndPoint address_;
  std::string received_;
  std::string request_;
  base::OnceClosure request_read_;
  std::vector<uint64_t> capsules_;
};

// The machine's own socket factory, counting the connections asked of it.
// A socket asks for its connection in a task it posts, so a test that has
// run the posted tasks reads here whether one was asked for, where the
// proxy's accept of it waits for I/O that can complete later.
class CountingSocketFactory : public net::ClientSocketFactory {
 public:
  int connections() const { return connections_; }

  std::unique_ptr<net::DatagramClientSocket> CreateDatagramClientSocket(
      net::DatagramSocket::BindType bind_type,
      net::handles::NetworkHandle target_network,
      net::NetLog* net_log,
      const net::NetLogSource& source) override {
    return Default().CreateDatagramClientSocket(bind_type, target_network,
                                                net_log, source);
  }

  std::unique_ptr<net::TransportClientSocket> CreateTransportClientSocket(
      const net::AddressList& addresses,
      net::handles::NetworkHandle target_network,
      std::unique_ptr<net::SocketPerformanceWatcher> socket_performance_watcher,
      net::NetworkQualityEstimator* network_quality_estimator,
      net::NetLog* net_log,
      const net::NetLogSource& source) override {
    ++connections_;
    return Default().CreateTransportClientSocket(
        addresses, target_network, std::move(socket_performance_watcher),
        network_quality_estimator, net_log, source);
  }

  std::unique_ptr<net::SSLClientSocket> CreateSSLClientSocket(
      net::SSLClientContext* context,
      std::unique_ptr<net::StreamSocket> stream_socket,
      const net::HostPortPair& host_and_port,
      const net::SSLConfig& ssl_config) override {
    return Default().CreateSSLClientSocket(context, std::move(stream_socket),
                                           host_and_port, ssl_config);
  }

 private:
  static net::ClientSocketFactory& Default() {
    return *net::ClientSocketFactory::GetDefaultFactory();
  }

  int connections_ = 0;
};

class ProxiedDatagramSocketTest : public testing::Test {
 protected:
  // A network context whose proxy is `relay`, or without one, that makes its
  // sockets with `factory` where one is given.
  std::unique_ptr<net::URLRequestContext> Context(
      const FakeRelay* relay,
      net::ClientSocketFactory* factory = nullptr) {
    auto builder = net::CreateTestURLRequestContextBuilder();
    if (factory) {
      builder->set_client_socket_factory_for_testing(factory);
    }
    if (relay) {
      builder->set_proxy_resolution_service(
          net::ConfiguredProxyResolutionService::CreateFixedForTest(
              relay->address().ToString(), TRAFFIC_ANNOTATION_FOR_TESTS));
    }
    return builder->Build();
  }

  std::unique_ptr<ProxiedDatagramSocket> Socket(net::URLRequestContext& context) {
    return std::make_unique<ProxiedDatagramSocket>(
        context,
        net::NetworkAnonymizationKey::CreateSameSite(
            net::SchemefulSite(GURL("https://page.test"))),
        nullptr);
  }

  static int Send(ProxiedDatagramSocket& socket, std::string_view payload) {
    auto buffer = base::MakeRefCounted<net::StringIOBuffer>(std::string(payload));
    return socket.SendTo(buffer.get(), buffer->size(), Peer(),
                         base::DoNothing());
  }

  // Reads one datagram, waiting for it, and returns it with its peer, or the
  // error that ended the read.
  static std::pair<int, std::string> Receive(ProxiedDatagramSocket& socket,
                                             net::IPEndPoint& peer) {
    auto buffer = base::MakeRefCounted<net::IOBufferWithSize>(2048);
    base::test::TestFuture<int> read;
    int result = socket.RecvFrom(buffer.get(), buffer->size(), &peer,
                                 read.GetCallback());
    if (result == net::ERR_IO_PENDING) {
      result = read.Get();
    }
    return {result, result > 0 ? std::string(base::as_string_view(
                                     buffer->first(static_cast<size_t>(result))))
                               : std::string()};
  }

  base::test::TaskEnvironment environment_{
      base::test::TaskEnvironment::MainThreadType::IO};
};

TEST_F(ProxiedDatagramSocketTest, CarriesDatagramsThroughTheProxy) {
  FakeRelay relay;
  auto context = Context(&relay);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  net::IPEndPoint local;
  ASSERT_EQ(socket->GetLocalAddress(&local), net::OK);
  EXPECT_TRUE(local.address().IsZero());
  EXPECT_GE(local.port(), 49152);
  EXPECT_LE(local.port(), 60999);
  // Sent before the association opens, so it waits for it.
  EXPECT_EQ(Send(*socket, "ping"), 4);
  net::IPEndPoint peer;
  EXPECT_EQ(Receive(*socket, peer), std::make_pair(9, std::string("echo:ping")));
  EXPECT_EQ(peer, Peer());
  EXPECT_EQ(Send(*socket, "pong"), 4);
  EXPECT_EQ(Receive(*socket, peer), std::make_pair(9, std::string("echo:pong")));

  EXPECT_TRUE(relay.request().starts_with(
      "GET /.well-known/masque/udp/%2A/%2A/ HTTP/1.1\r\n"));
  for (const char* header :
       {"Upgrade: connect-udp\r\n", "Connection: Upgrade\r\n",
        "Capsule-Protocol: ?1\r\n", "Connect-UDP-Bind: ?1\r\n"}) {
    EXPECT_NE(relay.request().find(header), std::string::npos) << header;
  }
  // The uncompressed context first, then the datagrams.
  EXPECT_EQ(relay.capsules(), (std::vector<uint64_t>{0x11, 0x00, 0x00}));
}

TEST_F(ProxiedDatagramSocketTest, KeepsAPortItIsGivenAndTakesNoAddressOfTheMachine) {
  FakeRelay relay;
  auto context = Context(&relay);
  auto socket = Socket(*context);
  EXPECT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4Localhost(), 0)),
            net::ERR_ADDRESS_INVALID);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv6AllZeros(), 50000)),
            net::OK);
  net::IPEndPoint local;
  ASSERT_EQ(socket->GetLocalAddress(&local), net::OK);
  EXPECT_EQ(local, net::IPEndPoint(net::IPAddress::IPv6AllZeros(), 50000));
}

TEST_F(ProxiedDatagramSocketTest, FailsWithoutAProxyAndSendsNothing) {
  auto context = Context(nullptr);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  EXPECT_EQ(Send(*socket, "ping"), 4);
  net::IPEndPoint peer;
  EXPECT_EQ(Receive(*socket, peer).first, net::ERR_NO_SUPPORTED_PROXIES);
  EXPECT_EQ(Send(*socket, "ping"), net::ERR_NO_SUPPORTED_PROXIES);
}

TEST_F(ProxiedDatagramSocketTest, FailsWhenTheProxyRefusesTheAssociation) {
  FakeRelay relay(400);
  auto context = Context(&relay);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  EXPECT_EQ(Send(*socket, "ping"), 4);
  net::IPEndPoint peer;
  EXPECT_EQ(Receive(*socket, peer).first, net::ERR_TUNNEL_CONNECTION_FAILED);
  EXPECT_TRUE(relay.capsules().empty());
}

TEST_F(ProxiedDatagramSocketTest, EndsWhenTheProxyClosesTheContext) {
  FakeRelay relay(101, /*close_context=*/true);
  auto context = Context(&relay);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  net::IPEndPoint peer;
  EXPECT_EQ(Receive(*socket, peer).first, net::ERR_CONNECTION_CLOSED);
}

// A reset of the association's connection, as a proxy that refuses the
// connection sends, ends the socket for good. It reports that end as a closed
// connection every time it is asked, never as a reset: a UDP socket reports a
// reset for one datagram and reads on, and WebRTC's reader, told of one
// again and again with no wait between, read forever on the network
// service's thread.
TEST_F(ProxiedDatagramSocketTest, EndsAsClosedWhenTheProxyResetsTheAssociation) {
  FakeRelay relay(/*status=*/101, /*close_context=*/false, /*accept=*/false);
  net::MockClientSocketFactory factory;
  net::MockRead reads[] = {net::MockRead(net::ASYNC, net::ERR_CONNECTION_RESET)};
  // The request is never taken, as a proxy that resets the connection takes none.
  net::MockWrite writes[] = {net::MockWrite(net::SYNCHRONOUS, net::ERR_IO_PENDING)};
  net::StaticSocketDataProvider data(reads, writes);
  factory.AddSocketDataProvider(&data);
  auto context = Context(&relay, &factory);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  net::IPEndPoint peer;
  EXPECT_EQ(Receive(*socket, peer).first, net::ERR_CONNECTION_CLOSED);
  EXPECT_TRUE(data.AllReadDataConsumed());
  // Asked again, as a reader that took the end for one datagram's would ask.
  for (int again = 0; again < 2; ++again) {
    EXPECT_EQ(Receive(*socket, peer).first, net::ERR_CONNECTION_CLOSED);
    EXPECT_EQ(Send(*socket, "ping"), net::ERR_CONNECTION_CLOSED);
  }
}

TEST_F(ProxiedDatagramSocketTest, OpensNothingOnceClosed) {
  // A relay that accepts nothing, so that the test holds where an accept
  // completes after the loop is idle: what the relay sees cannot tell a
  // socket that opened nothing from one whose connection waits to be
  // accepted, so the test reads the factory the socket asks.
  FakeRelay relay(/*status=*/101, /*close_context=*/false, /*accept=*/false);
  CountingSocketFactory factory;
  auto context = Context(&relay, &factory);
  auto socket = Socket(*context);
  ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  EXPECT_EQ(Send(*socket, "ping"), 4);
  socket->Close();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(factory.connections(), 0);
  EXPECT_EQ(Send(*socket, "ping"), net::ERR_SOCKET_NOT_CONNECTED);

  // A socket left open asks the same factory for its connection, in the
  // tasks the loop has run.
  auto open = Socket(*context);
  ASSERT_EQ(open->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
            net::OK);
  EXPECT_EQ(Send(*open, "ping"), 4);
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(factory.connections(), 1);
}

TEST_F(ProxiedDatagramSocketTest, RunsNoCallbackOnceDestroyed) {
  // Before the proxy is looked up, and once its connection waits for an
  // answer that never comes.
  for (const bool connected : {false, true}) {
    FakeRelay relay(/*status=*/0);
    auto context = Context(&relay);
    auto socket = Socket(*context);
    ASSERT_EQ(socket->Listen(net::IPEndPoint(net::IPAddress::IPv4AllZeros(), 0)),
              net::OK);
    EXPECT_EQ(Send(*socket, "ping"), 4);
    auto buffer = base::MakeRefCounted<net::IOBufferWithSize>(2048);
    net::IPEndPoint peer;
    bool called = false;
    ASSERT_EQ(socket->RecvFrom(buffer.get(), buffer->size(), &peer,
                               base::BindOnce([](bool* called, int) { *called = true; },
                                              &called)),
              net::ERR_IO_PENDING);
    if (connected) {
      relay.WaitForRequest();
    }
    socket.reset();
    base::RunLoop().RunUntilIdle();
    EXPECT_FALSE(called) << connected;
  }
}

// A datagram as the property tests give one: IPv4 or IPv6, sixteen bytes of
// which IPv4 takes the first four, a port and a payload.
using GivenDatagram =
    std::tuple<bool, std::array<uint8_t, 16>, uint16_t, std::vector<uint8_t>>;

AssociationDatagram DatagramOf(const GivenDatagram& given) {
  const auto& [ipv4, bytes, port, payload] = given;
  const net::IPAddress address = ipv4 ? net::IPAddress(base::span(bytes).first<4>())
                                      : net::IPAddress(base::span(bytes));
  return {net::IPEndPoint(address, port), payload};
}

// Feeds `bytes` to `reader` in chunks that end where `cuts` say, each cut
// taken modulo what is left, and returns what it read and its last state.
std::pair<std::vector<AssociationDatagram>, AssociationReader::State> ReadInChunks(
    AssociationReader& reader,
    base::span<const uint8_t> bytes,
    const std::vector<size_t>& cuts) {
  std::vector<AssociationDatagram> read;
  AssociationReader::State state = AssociationReader::State::kOpen;
  size_t at = 0;
  for (size_t cut : cuts) {
    if (at == bytes.size()) {
      break;
    }
    const size_t length = cut % (bytes.size() - at + 1);
    state = reader.Append(bytes.subspan(at, length), read);
    at += length;
  }
  state = reader.Append(bytes.subspan(at), read);
  return {std::move(read), state};
}

// Every datagram encoded reads back whole and in order, however the stream
// is cut, at every width of the capsule's length.
void ReadsBackEveryDatagramInAnyChunks(const std::vector<GivenDatagram>& given,
                                       const std::vector<size_t>& cuts) {
  std::vector<AssociationDatagram> sent;
  std::string stream;
  for (const GivenDatagram& datagram : given) {
    sent.push_back(DatagramOf(datagram));
    stream += EncodeDatagramCapsule(sent.back().peer, sent.back().payload);
  }
  AssociationReader reader;
  auto [read, state] = ReadInChunks(reader, base::as_byte_span(stream), cuts);
  EXPECT_EQ(state, AssociationReader::State::kOpen);
  EXPECT_EQ(read, sent);
}
FUZZ_TEST(AssociationReaderTest, ReadsBackEveryDatagramInAnyChunks)
    .WithDomains(
        fuzztest::VectorOf(
            fuzztest::TupleOf(fuzztest::Arbitrary<bool>(),
                              fuzztest::Arbitrary<std::array<uint8_t, 16>>(),
                              fuzztest::Arbitrary<uint16_t>(),
                              fuzztest::VectorOf(fuzztest::Arbitrary<uint8_t>())
                                  .WithMaxSize(20'000)))
            .WithMaxSize(6),
        fuzztest::VectorOf(fuzztest::Arbitrary<size_t>()).WithMaxSize(12));

// Any bytes, in any chunks, read without failing, as datagrams or none: the
// reader never reads past what it was given.
void ReadsAnyBytes(const std::vector<uint8_t>& bytes,
                   const std::vector<size_t>& cuts) {
  AssociationReader reader;
  auto [read, state] = ReadInChunks(reader, bytes, cuts);
  for (const AssociationDatagram& datagram : read) {
    EXPECT_LE(datagram.payload.size(), bytes.size());
  }
}
FUZZ_TEST(AssociationReaderTest, ReadsAnyBytes)
    .WithDomains(fuzztest::VectorOf(fuzztest::Arbitrary<uint8_t>()).WithMaxSize(4096),
                 fuzztest::VectorOf(fuzztest::Arbitrary<size_t>()).WithMaxSize(12));

TEST(AssociationReaderTest, ReadsEachWidthOfALength) {
  // Capsules whose values take one, two and four bytes of length, at each
  // width's edges: 8 bytes of context, version, IPv4 address and port, then
  // the payload.
  for (const size_t payload : {0u, 55u, 56u, 16375u, 16376u, 65507u}) {
    const net::IPEndPoint peer(net::IPAddress(192, 0, 2, 1), 3478);
    const std::vector<uint8_t> bytes(payload, 0x5a);
    const std::string capsule = EncodeDatagramCapsule(peer, bytes);
    AssociationReader reader;
    std::vector<AssociationDatagram> read;
    // All but the last byte, then the last.
    EXPECT_EQ(reader.Append(base::as_byte_span(capsule).first(capsule.size() - 1), read),
              AssociationReader::State::kOpen);
    EXPECT_TRUE(read.empty()) << payload;
    reader.Append(base::as_byte_span(capsule).last(1u), read);
    ASSERT_EQ(read.size(), 1u) << payload;
    EXPECT_EQ(read[0].peer, peer);
    EXPECT_EQ(read[0].payload, bytes);
  }
}

TEST(AssociationReaderTest, SkipsWhatIsNotItsContextsAndEndsWhenItIsClosed) {
  const net::IPEndPoint peer(net::IPAddress(192, 0, 2, 1), 3478);
  const std::string datagram = EncodeDatagramCapsule(peer, base::as_byte_span(std::string("hi")));
  // An acknowledgement of context 2, an unknown capsule, another context's
  // datagram, a datagram of an unknown IP version, then a datagram.
  const std::string stream = std::string("\x12\x01\x02", 3) +
                             std::string("\x21\x02\xaa\xbb", 4) +
                             std::string("\x00\x03\x04hi", 5) +
                             std::string("\x00\x04\x02\x05hi", 6) + datagram;
  AssociationReader reader;
  std::vector<AssociationDatagram> read;
  EXPECT_EQ(reader.Append(base::as_byte_span(stream), read),
            AssociationReader::State::kOpen);
  ASSERT_EQ(read.size(), 1u);
  EXPECT_EQ(read[0].peer, peer);
  // The context closed, and nothing read after it.
  EXPECT_EQ(reader.Append(base::as_byte_span(std::string("\x13\x01\x02", 3) + datagram), read),
            AssociationReader::State::kClosed);
  EXPECT_EQ(read.size(), 1u);
}

TEST(AssociationReaderTest, EndsAtACapsuleLongerThanAnyDatagram) {
  AssociationReader reader;
  std::vector<AssociationDatagram> read;
  // A datagram capsule of 2^20 bytes, by its four-byte length.
  EXPECT_EQ(reader.Append(base::as_byte_span(std::string("\x00\x80\x10\x00\x00", 5)), read),
            AssociationReader::State::kMalformed);
  EXPECT_TRUE(read.empty());
}

}  // namespace
}  // namespace xrio

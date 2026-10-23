// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/name_refusing_socket_factory.h"

#include <memory>
#include <string>
#include <vector>

#include "base/test/task_environment.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/webrtc/api/environment/environment_factory.h"
#include "third_party/webrtc/rtc_base/ip_address.h"
#include "third_party/webrtc/rtc_base/socket_address.h"

namespace xrio {
namespace {

// Records which kind of socket it was asked for, and opens none.
class RecordingSocketFactory final : public webrtc::PacketSocketFactory {
 public:
  std::unique_ptr<webrtc::AsyncPacketSocket> CreateUdpSocket(
      const webrtc::Environment&,
      const webrtc::SocketAddress&,
      uint16_t,
      uint16_t) override {
    asked.push_back("udp");
    return nullptr;
  }
  std::unique_ptr<webrtc::AsyncPacketSocket> CreateClientUdpSocket(
      const webrtc::Environment&,
      const webrtc::SocketAddress&,
      const webrtc::SocketAddress& remote_address,
      uint16_t,
      uint16_t,
      const webrtc::PacketSocketTcpOptions&) override {
    asked.push_back("udp client to " + remote_address.hostname());
    return nullptr;
  }
  std::unique_ptr<webrtc::AsyncListenSocket> CreateServerTcpSocket(
      const webrtc::Environment&,
      const webrtc::SocketAddress&,
      uint16_t,
      uint16_t,
      int) override {
    asked.push_back("tcp server");
    return nullptr;
  }
  std::unique_ptr<webrtc::AsyncPacketSocket> CreateClientTcpSocket(
      const webrtc::Environment&,
      const webrtc::SocketAddress&,
      const webrtc::SocketAddress& remote_address,
      const webrtc::PacketSocketTcpOptions&) override {
    asked.push_back("tcp client to " + remote_address.hostname());
    return nullptr;
  }
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> CreateAsyncDnsResolver()
      override {
    asked.push_back("resolver");
    return nullptr;
  }

  std::vector<std::string> asked;
};

class NameRefusingSocketFactoryTest : public testing::Test {
 protected:
  // A name the machine's resolvers would answer if they were asked.
  const webrtc::SocketAddress name_{"localhost", 9999};

  base::test::TaskEnvironment task_environment_;
  RecordingSocketFactory sockets_;
  std::unique_ptr<webrtc::PacketSocketFactory> factory_ =
      CreateNameRefusingPacketSocketFactory(sockets_);
};

void ExpectFailed(const webrtc::AsyncDnsResolverResult& result) {
  EXPECT_NE(result.GetError(), 0);
  webrtc::SocketAddress address;
  EXPECT_FALSE(result.GetResolvedAddress(AF_INET, &address));
  EXPECT_FALSE(result.GetResolvedAddress(AF_INET6, &address));
}

TEST_F(NameRefusingSocketFactoryTest, OpensEverySocketWithTheFactoryItWraps) {
  const webrtc::Environment env = webrtc::CreateEnvironment();
  const webrtc::SocketAddress any("0.0.0.0", 0);
  factory_->CreateUdpSocket(env, any, 0, 0);
  factory_->CreateClientUdpSocket(env, any,
                                  webrtc::SocketAddress("peer.example", 9999),
                                  0, 0, webrtc::PacketSocketTcpOptions());
  factory_->CreateServerTcpSocket(env, any, 0, 0, 0);
  factory_->CreateClientTcpSocket(env, any,
                                  webrtc::SocketAddress("turn.example", 3478),
                                  webrtc::PacketSocketTcpOptions());
  EXPECT_EQ(sockets_.asked,
            (std::vector<std::string>{"udp", "udp client to peer.example",
                                      "tcp server",
                                      "tcp client to turn.example"}));
}

TEST_F(NameRefusingSocketFactoryTest, ResolvesNoNameAndAsksNoResolver) {
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
      factory_->CreateAsyncDnsResolver();
  ASSERT_TRUE(resolver);
  int calls = 0;
  resolver->Start(name_, [&calls] { ++calls; });
  EXPECT_EQ(calls, 0);

  task_environment_.RunUntilIdle();
  EXPECT_EQ(calls, 1);
  ExpectFailed(resolver->result());
  EXPECT_TRUE(sockets_.asked.empty());
}

TEST_F(NameRefusingSocketFactoryTest, FailsForEitherFamily) {
  for (int family : {AF_INET, AF_INET6}) {
    std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
        factory_->CreateAsyncDnsResolver();
    int calls = 0;
    resolver->Start(name_, family, [&calls] { ++calls; });
    EXPECT_EQ(calls, 0);

    task_environment_.RunUntilIdle();
    EXPECT_EQ(calls, 1);
    ExpectFailed(resolver->result());
  }
}

TEST_F(NameRefusingSocketFactoryTest, CallsNothingOnceDestroyed) {
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
      factory_->CreateAsyncDnsResolver();
  bool called = false;
  resolver->Start(name_, [&called] { called = true; });
  resolver.reset();

  task_environment_.RunUntilIdle();
  EXPECT_FALSE(called);
}

// WebRTC may keep a resolver in a list before starting it, read its result
// from the callback and erase it there.
TEST_F(NameRefusingSocketFactoryTest, MayBeDestroyedByItsCallback) {
  std::vector<std::unique_ptr<webrtc::AsyncDnsResolverInterface>> resolvers;
  resolvers.push_back(factory_->CreateAsyncDnsResolver());
  webrtc::AsyncDnsResolverInterface* resolver = resolvers.back().get();
  int calls = 0;
  resolver->Start(name_, [&] {
    ++calls;
    ExpectFailed(resolver->result());
    resolvers.clear();
  });

  task_environment_.RunUntilIdle();
  EXPECT_EQ(calls, 1);
  EXPECT_TRUE(resolvers.empty());
}

}  // namespace
}  // namespace xrio

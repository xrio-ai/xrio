// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/name_refusing_dns_resolver.h"

#include <memory>
#include <vector>

#include "base/test/task_environment.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/webrtc/rtc_base/ip_address.h"
#include "third_party/webrtc/rtc_base/socket_address.h"

namespace xrio {
namespace {

class NameRefusingDnsResolverTest : public testing::Test {
 protected:
  // A name the machine's resolvers would answer if it were asked.
  const webrtc::SocketAddress name_{"localhost", 9999};

  base::test::TaskEnvironment task_environment_;
  std::unique_ptr<webrtc::AsyncDnsResolverFactoryInterface> factory_ =
      CreateNameRefusingDnsResolverFactory();
};

void ExpectFailed(const webrtc::AsyncDnsResolverResult& result) {
  EXPECT_NE(result.GetError(), 0);
  webrtc::SocketAddress address;
  EXPECT_FALSE(result.GetResolvedAddress(AF_INET, &address));
  EXPECT_FALSE(result.GetResolvedAddress(AF_INET6, &address));
}

TEST_F(NameRefusingDnsResolverTest, FailsOnceStartHasReturned) {
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
      factory_->Create();
  int calls = 0;
  resolver->Start(name_, [&calls] { ++calls; });
  EXPECT_EQ(calls, 0);

  task_environment_.RunUntilIdle();
  EXPECT_EQ(calls, 1);
  ExpectFailed(resolver->result());
}

TEST_F(NameRefusingDnsResolverTest, FailsForEitherFamily) {
  for (int family : {AF_INET, AF_INET6}) {
    std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
        factory_->Create();
    int calls = 0;
    resolver->Start(name_, family, [&calls] { ++calls; });
    EXPECT_EQ(calls, 0);

    task_environment_.RunUntilIdle();
    EXPECT_EQ(calls, 1);
    ExpectFailed(resolver->result());
  }
}

// CreateAndResolve's caller holds the resolver only once it returns.
TEST_F(NameRefusingDnsResolverTest, CreateAndResolveFailsOnceItHasReturned) {
  int calls = 0;
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
      factory_->CreateAndResolve(name_, [&calls] { ++calls; });
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver_for_family =
      factory_->CreateAndResolve(name_, AF_INET, [&calls] { ++calls; });
  EXPECT_EQ(calls, 0);

  task_environment_.RunUntilIdle();
  EXPECT_EQ(calls, 2);
  ExpectFailed(resolver->result());
  ExpectFailed(resolver_for_family->result());
}

TEST_F(NameRefusingDnsResolverTest, CallsNothingOnceDestroyed) {
  std::unique_ptr<webrtc::AsyncDnsResolverInterface> resolver =
      factory_->Create();
  bool called = false;
  resolver->Start(name_, [&called] { called = true; });
  resolver.reset();

  task_environment_.RunUntilIdle();
  EXPECT_FALSE(called);
}

// P2PTransportChannel keeps each resolver in a list before starting it, reads
// its result from the callback, and erases it there.
TEST_F(NameRefusingDnsResolverTest, MayBeDestroyedByItsCallback) {
  std::vector<std::unique_ptr<webrtc::AsyncDnsResolverInterface>> resolvers;
  resolvers.push_back(factory_->Create());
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

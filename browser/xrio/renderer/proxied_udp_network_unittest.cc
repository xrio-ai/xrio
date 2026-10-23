// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/proxied_udp_network.h"

#include <memory>
#include <string>
#include <utility>

#include "base/memory/scoped_refptr.h"
#include "base/run_loop.h"
#include "base/test/task_environment.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/re2/src/re2/re2.h"

namespace xrio {
namespace {

// The manager Chromium gives a peer connection under such a policy, which
// lists no network: here, one whose updates and notifications a test sees.
class BlockedNetworkManager final : public webrtc::NetworkManagerBase {
 public:
  void StartUpdating() override { ++started; }
  void StopUpdating() override { ++stopped; }
  std::vector<const webrtc::Network*> GetNetworks() const override { return {}; }
  bool GetDefaultLocalAddress(int family,
                              webrtc::IPAddress* address) const override {
    // The machine's address, which the proxied manager must never give.
    *address = webrtc::IPAddress(0xc6336407u);
    return true;
  }
  void Changed() { NotifyNetworksChanged(); }

  int started = 0;
  int stopped = 0;
};

// The name `responder` gives `address`, once its answer has come.
std::string NameOf(NameOnlyMdnsResponder& responder,
                   const webrtc::IPAddress& address) {
  std::string name;
  responder.CreateNameForAddress(
      address, [&name](const webrtc::IPAddress&, absl::string_view created) {
        name = std::string(created);
      });
  EXPECT_TRUE(name.empty()) << "The responder answered at once";
  base::RunLoop().RunUntilIdle();
  return name;
}

bool Removed(NameOnlyMdnsResponder& responder, const webrtc::IPAddress& address) {
  bool removed = false;
  responder.RemoveNameForAddress(address,
                                 [&removed](bool result) { removed = result; });
  base::RunLoop().RunUntilIdle();
  return removed;
}

class ProxiedUdpNetworkTest : public testing::Test {
 protected:
  base::test::TaskEnvironment environment_;
};

TEST_F(ProxiedUdpNetworkTest, NamesEachAddressAsChromeDoesWhileItIsHeld) {
  auto responder = base::MakeRefCounted<NameOnlyMdnsResponder>();
  const webrtc::IPAddress loopback(0x7f000001u);
  const std::string name = NameOf(*responder, loopback);
  EXPECT_TRUE(RE2::FullMatch(
      name, "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.local"))
      << name;
  // The same name for a second holder, and another address's of its own.
  EXPECT_EQ(NameOf(*responder, loopback), name);
  EXPECT_NE(NameOf(*responder, webrtc::IPAddress(0x7f000002u)), name);
  EXPECT_FALSE(Removed(*responder, loopback));
  EXPECT_TRUE(Removed(*responder, loopback));
  EXPECT_FALSE(Removed(*responder, loopback));
  // Once no one holds it, the address gets a new name.
  EXPECT_NE(NameOf(*responder, loopback), name);
}

TEST_F(ProxiedUdpNetworkTest, GathersOnTheIpv4AnyAddressBehindTheLoopbackAlone) {
  auto responder = base::MakeRefCounted<NameOnlyMdnsResponder>();
  auto manager = CreateProxiedUdpNetworkManager(
      std::make_unique<BlockedNetworkManager>(), responder);

  EXPECT_EQ(manager->enumeration_permission(),
            webrtc::NetworkManager::ENUMERATION_BLOCKED);
  EXPECT_TRUE(manager->GetNetworks().empty());
  const auto networks = manager->GetAnyAddressNetworks();
  ASSERT_EQ(networks.size(), 1u);
  EXPECT_EQ(networks[0]->family(), AF_INET);
  EXPECT_TRUE(webrtc::IPIsAny(networks[0]->GetBestIP()));
  EXPECT_EQ(networks[0]->GetMdnsResponder(), responder.get());
  EXPECT_EQ(manager->GetMdnsResponder(), responder.get());

  webrtc::IPAddress address;
  ASSERT_TRUE(manager->GetDefaultLocalAddress(AF_INET, &address));
  EXPECT_EQ(address, webrtc::IPAddress(0x7f000001u));
  EXPECT_FALSE(manager->GetDefaultLocalAddress(AF_INET6, &address));
}

TEST_F(ProxiedUdpNetworkTest, ForwardsUpdatesToAndChangesFromTheBlockedManager) {
  auto blocked = std::make_unique<BlockedNetworkManager>();
  BlockedNetworkManager* inner = blocked.get();
  auto manager = CreateProxiedUdpNetworkManager(
      std::move(blocked), base::MakeRefCounted<NameOnlyMdnsResponder>());
  int changes = 0;
  manager->SubscribeNetworksChanged(&changes, [&changes] { ++changes; });
  manager->StartUpdating();
  manager->StartUpdating();
  inner->Changed();
  manager->StopUpdating();
  EXPECT_EQ(inner->started, 2);
  EXPECT_EQ(inner->stopped, 1);
  EXPECT_EQ(changes, 1);
  manager->UnsubscribeNetworksChanged(&changes);
}

}  // namespace
}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/proxied_name_resolver.h"

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/run_loop.h"
#include "base/synchronization/lock.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "net/base/ip_address.h"
#include "net/base/network_anonymization_key.h"
#include "net/base/schemeful_site.h"
#include "net/http/http_status_code.h"
#include "net/proxy_resolution/configured_proxy_resolution_service.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "net/test/embedded_test_server/http_request.h"
#include "net/test/embedded_test_server/http_response.h"
#include "net/traffic_annotation/network_traffic_annotation_test_helper.h"
#include "net/url_request/url_request_context.h"
#include "net/url_request/url_request_context_builder.h"
#include "net/url_request/url_request_test_util.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace xrio {
namespace {

using net::test_server::BasicHttpResponse;
using net::test_server::HttpRequest;
using net::test_server::HttpResponse;
using net::test_server::HungResponse;

net::IPAddress Address(const std::string& literal) {
  net::IPAddress address;
  CHECK(address.AssignFromIPLiteral(literal));
  return address;
}

// The path and query of the name request for `name`: the test server reads a
// proxied request's target as that, and its host from the Host header.
std::string Target(const std::string& name) {
  const GURL url = NameRequestUrl(name);
  return url.PathForRequest();
}

// A stand-in for the Engine's Relay: a proxy that answers name requests from
// `answers`, by path and query, and records what it received. Its answers
// may be cached, which the Relay's are not, so that a test sees a request
// that a cache would answer. Both contexts require a network key, as the
// network service's do.
class ProxiedNameResolverTest : public testing::Test {
 protected:
  void SetUp() override {
    proxy_.RegisterRequestHandler(base::BindRepeating(
        &ProxiedNameResolverTest::Answer, base::Unretained(this)));
    ASSERT_TRUE(proxy_.Start());
    auto builder = net::CreateTestURLRequestContextBuilder();
    builder->set_proxy_resolution_service(
        net::ConfiguredProxyResolutionService::CreateFixedForTest(
            proxy_.host_port_pair().ToString(), TRAFFIC_ANNOTATION_FOR_TESTS));
    builder->set_require_network_anonymization_key(true);
    proxied_context_ = builder->Build();
    auto direct = net::CreateTestURLRequestContextBuilder();
    direct->set_require_network_anonymization_key(true);
    direct_context_ = direct->Build();
  }

  std::unique_ptr<HttpResponse> Answer(const HttpRequest& request) {
    {
      base::AutoLock lock(lock_);
      received_.push_back(request);
    }
    auto found = answers_.find(request.relative_url);
    if (found == answers_.end()) {
      auto response = std::make_unique<BasicHttpResponse>();
      response->set_code(net::HTTP_BAD_GATEWAY);
      return response;
    }
    if (found->second.starts_with("redirect:")) {
      auto response = std::make_unique<BasicHttpResponse>();
      response->set_code(net::HTTP_FOUND);
      response->AddCustomHeader("Location", found->second.substr(9));
      return response;
    }
    if (found->second == "hang") {
      // Tells the test thread, which waits for nothing else to happen.
      std::move(on_hang_).Run();
      return std::make_unique<HungResponse>();
    }
    auto response = std::make_unique<BasicHttpResponse>();
    response->set_content(found->second);
    response->set_content_type("application/json");
    response->AddCustomHeader("Cache-Control", "max-age=600");
    return response;
  }

  std::vector<HttpRequest> Received() {
    base::AutoLock lock(lock_);
    return received_;
  }

  // Resolves through `context`, for a frame keyed with `key`, with a machine
  // resolver that records its calls and answers `machine_answer`.
  net::IPAddressList Resolve(net::URLRequestContext& context,
                             const std::string& name,
                             std::optional<net::AddressFamily> family,
                             const net::NetworkAnonymizationKey& key) {
    ProxiedNameResolver resolver(context, key, MachineResolver());
    base::test::TestFuture<const net::IPAddressList&> resolved;
    bool returned = false;
    resolver.Resolve(
        name, family, /*enable_mdns=*/true,
        base::BindOnce(
            [](bool* returned,
               base::OnceCallback<void(const net::IPAddressList&)> callback,
               const net::IPAddressList& addresses) {
              EXPECT_TRUE(*returned) << "The callback ran inside Resolve";
              std::move(callback).Run(addresses);
            },
            &returned, resolved.GetCallback()));
    returned = true;
    return resolved.Take();
  }
  net::IPAddressList Resolve(net::URLRequestContext& context,
                             const std::string& name,
                             std::optional<net::AddressFamily> family) {
    return Resolve(context, name, family, key_);
  }

  ProxiedNameResolver::MachineResolver MachineResolver() {
    return base::BindRepeating(
        [](ProxiedNameResolverTest* test, const std::string& host_name,
           std::optional<net::AddressFamily> family, bool enable_mdns,
           ProxiedNameResolver::Callback callback) {
          test->machine_calls_.push_back({host_name, family, enable_mdns});
          std::move(callback).Run(test->machine_answer_);
        },
        base::Unretained(this));
  }

  struct MachineCall {
    std::string host_name;
    std::optional<net::AddressFamily> family;
    bool enable_mdns;
  };

  base::test::TaskEnvironment task_environment_{
      base::test::TaskEnvironment::MainThreadType::IO};
  net::test_server::EmbeddedTestServer proxy_;
  std::map<std::string, std::string> answers_;
  base::Lock lock_;
  std::vector<HttpRequest> received_;
  std::unique_ptr<net::URLRequestContext> proxied_context_;
  std::unique_ptr<net::URLRequestContext> direct_context_;
  std::vector<MachineCall> machine_calls_;
  net::IPAddressList machine_answer_{Address("192.0.2.1")};
  // A frame's key, as the network service gives a P2P socket manager.
  const net::NetworkAnonymizationKey key_ =
      net::NetworkAnonymizationKey::CreateSameSite(
          net::SchemefulSite(GURL("https://page.example")));
  // Run on the test server's thread when it holds a request it never answers.
  base::OnceClosure on_hang_ = base::DoNothing();
};

TEST_F(ProxiedNameResolverTest, AsksTheProxyNotTheMachine) {
  answers_[Target("peer.example")] =
      R"({"addresses":["93.184.215.14","2606:2800:21f:cb07::6801"]})";
  EXPECT_EQ(Resolve(*proxied_context_, "peer.example", std::nullopt),
            (net::IPAddressList{Address("93.184.215.14"),
                                Address("2606:2800:21f:cb07::6801")}));
  const std::vector<HttpRequest> received = Received();
  ASSERT_EQ(received.size(), 1u);
  EXPECT_EQ(received[0].relative_url, "/?name=peer.example");
  EXPECT_EQ(received[0].headers.at("Host"), "name-request.invalid");
  EXPECT_EQ(received[0].headers.at(kNameRequestHeader), "1");
  EXPECT_TRUE(machine_calls_.empty());
}

TEST_F(ProxiedNameResolverTest, AsksTheProxyEachTime) {
  answers_[Target("peer.example")] = R"({"addresses":["93.184.215.14"]})";
  for (int time = 0; time < 2; ++time) {
    EXPECT_EQ(Resolve(*proxied_context_, "peer.example", std::nullopt),
              (net::IPAddressList{Address("93.184.215.14")}));
  }
  // The proxy's answer may be cached, but the second request reached it.
  EXPECT_EQ(Received().size(), 2u);
}

TEST_F(ProxiedNameResolverTest, AsksTheProxyForAFrameWithoutAKey) {
  answers_[Target("peer.example")] = R"({"addresses":["93.184.215.14"]})";
  EXPECT_EQ(Resolve(*proxied_context_, "peer.example", std::nullopt,
                    net::NetworkAnonymizationKey()),
            (net::IPAddressList{Address("93.184.215.14")}));
  EXPECT_EQ(Received().size(), 1u);
}

TEST_F(ProxiedNameResolverTest, GivesOnlyTheAskedFamily) {
  answers_[Target("peer.example")] =
      R"({"addresses":["93.184.215.14","2606:2800:21f:cb07::6801"]})";
  EXPECT_EQ(
      Resolve(*proxied_context_, "peer.example", net::ADDRESS_FAMILY_IPV4),
      (net::IPAddressList{Address("93.184.215.14")}));
  EXPECT_EQ(
      Resolve(*proxied_context_, "peer.example", net::ADDRESS_FAMILY_IPV6),
      (net::IPAddressList{Address("2606:2800:21f:cb07::6801")}));
  // Blink's resolver gives AF_UNSPEC as this.
  EXPECT_EQ(Resolve(*proxied_context_, "peer.example",
                    net::ADDRESS_FAMILY_UNSPECIFIED),
            (net::IPAddressList{Address("93.184.215.14"),
                                Address("2606:2800:21f:cb07::6801")}));
}

TEST_F(ProxiedNameResolverTest, GivesNoAddressesWhenTheProxyDoesNotAnswer) {
  answers_[Target("malformed.example")] = R"({"addresses":)";
  answers_[Target("other.example")] =
      R"({"addresses":["not an address",7],"other":["93.184.215.14"]})";
  answers_[Target("long.example")] =
      std::string(32 * 1024, ' ') + R"({"addresses":["93.184.215.14"]})";
  // A redirect to a name request that the stand-in answers with an address.
  answers_[Target("target.example")] = R"({"addresses":["93.184.215.14"]})";
  answers_[Target("redirected.example")] =
      "redirect:" + NameRequestUrl("target.example").spec();
  // A name the stand-in does not know gets 502, as from the Relay.
  for (const char* name : {"refused.example", "malformed.example",
                           "other.example", "long.example",
                           "redirected.example"}) {
    EXPECT_TRUE(Resolve(*proxied_context_, name, std::nullopt).empty()) << name;
  }
  EXPECT_TRUE(machine_calls_.empty());
}

TEST_F(ProxiedNameResolverTest, ResolvesOnTheMachineWithoutAProxy) {
  EXPECT_EQ(Resolve(*direct_context_, "peer.example", net::ADDRESS_FAMILY_IPV4),
            machine_answer_);
  ASSERT_EQ(machine_calls_.size(), 1u);
  EXPECT_EQ(machine_calls_[0].host_name, "peer.example");
  EXPECT_EQ(machine_calls_[0].family, net::ADDRESS_FAMILY_IPV4);
  EXPECT_TRUE(machine_calls_[0].enable_mdns);
  EXPECT_TRUE(Received().empty());
}

TEST_F(ProxiedNameResolverTest, CallsNothingOnceDestroyed) {
  answers_[Target("slow.example")] = "hang";
  base::test::TestFuture<void> hung;
  on_hang_ = hung.GetSequenceBoundCallback();
  bool called = false;
  {
    ProxiedNameResolver resolver(*proxied_context_, key_, MachineResolver());
    resolver.Resolve(
        "slow.example", std::nullopt, /*enable_mdns=*/false,
        base::BindOnce(
            [](bool* called, const net::IPAddressList&) { *called = true; },
            &called));
    // Destroyed once the proxy has the request, which it never answers.
    ASSERT_TRUE(hung.Wait());
  }
  base::RunLoop().RunUntilIdle();
  EXPECT_FALSE(called);
}

}  // namespace
}  // namespace xrio

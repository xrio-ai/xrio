// SPDX-License-Identifier: AGPL-3.0-only
// The redirect the network service answers a navigation's first request with,
// which the browser asks for in the request's trusted parameters
// (xrio::GiveAnsweredRedirect): followed as one from the network, given to a
// navigation request alone, and refused from any loader factory but a trusted
// one.
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/run_loop.h"
#include "base/strings/strcat.h"
#include "base/synchronization/lock.h"
#include "base/thread_annotations.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/test_support/test_utils.h"
#include "net/base/isolation_info.h"
#include "net/base/mock_network_change_notifier.h"
#include "net/cookies/site_for_cookies.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "net/test/embedded_test_server/http_request.h"
#include "net/test/embedded_test_server/http_response.h"
#include "net/traffic_annotation/network_traffic_annotation_test_helper.h"
#include "services/network/public/cpp/http_request_headers_update_params.h"
#include "services/network/public/cpp/originating_process_id.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "services/network/test/test_url_loader_client.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "xrio/browser/answered_redirect.h"

namespace content {
namespace {

// The client hint a navigation removes and sets again on each redirect.
constexpr char kHint[] = "sec-ch-ua";
constexpr char kHintValue[] = "\"Chromium\";v=\"156\"";

class AnsweredRedirectNetworkTest : public testing::Test {
 public:
  AnsweredRedirectNetworkTest()
      : task_environment_(std::make_unique<BrowserTaskEnvironment>(
            BrowserTaskEnvironment::IO_MAINLOOP)),
        network_change_notifier_(
            net::test::MockNetworkChangeNotifier::Create()),
        browser_context_(std::make_unique<TestBrowserContext>()) {}

  ~AnsweredRedirectNetworkTest() override {
    browser_context_.reset();
    // The in-process network service goes with the task environment, before
    // the network change notifier its observers are registered with.
    task_environment_.reset();
  }

  void SetUp() override {
    server_.RegisterRequestHandler(base::BindRepeating(
        &AnsweredRedirectNetworkTest::Answer, base::Unretained(this)));
    ASSERT_TRUE(server_.Start());
  }

  // The server stops, and its handlers end, before the state they write goes.
  void TearDown() override {
    ASSERT_TRUE(server_.ShutdownAndWaitUntilComplete());
  }

 protected:
  // `/redirect` answers with a redirect to `/target?network`, `/bounce` with
  // one back to `/goto`, and every other path with an empty page; the headers
  // of each request are kept, by path and query, in the order sent.
  std::unique_ptr<net::test_server::HttpResponse> Answer(
      const net::test_server::HttpRequest& request) {
    {
      // The headers alone, without the request line, which names the path.
      const size_t end_of_line = request.all_headers.find("\r\n");
      base::AutoLock lock(lock_);
      received_[request.relative_url] =
          end_of_line == std::string::npos
              ? request.all_headers
              : request.all_headers.substr(end_of_line + 2);
    }
    auto response = std::make_unique<net::test_server::BasicHttpResponse>();
    if (request.relative_url == "/redirect" ||
        request.relative_url == "/bounce") {
      response->set_code(net::HTTP_FOUND);
      response->AddCustomHeader("Location", request.relative_url == "/bounce"
                                                ? "/goto"
                                                : "/target?network");
      return response;
    }
    response->set_content_type("text/html");
    return response;
  }

  std::optional<std::string> Received(const std::string& relative_url) {
    base::AutoLock lock(lock_);
    const auto found = received_.find(relative_url);
    return found == received_.end() ? std::nullopt
                                    : std::optional(found->second);
  }

  // A request for `url` as the browser makes a main frame's navigation, with
  // the redirect to answer, if any, in its trusted parameters.
  network::ResourceRequest Navigation(const GURL& url,
                                      const GURL& answer_with) const {
    const url::Origin origin = url::Origin::Create(url);
    network::ResourceRequest request;
    request.url = url;
    request.method = "GET";
    request.mode = network::mojom::RequestMode::kNavigate;
    request.redirect_mode = network::mojom::RedirectMode::kManual;
    request.destination = network::mojom::RequestDestination::kDocument;
    request.request_initiator = origin;
    request.site_for_cookies = net::SiteForCookies::FromOrigin(origin);
    request.update_first_party_url_on_redirect = true;
    request.headers.SetHeader("Upgrade-Insecure-Requests", "1");
    request.headers.SetHeader(kHint, kHintValue);
    request.headers.SetHeader(net::HttpRequestHeaders::kAccept, "text/html");
    request.trusted_params.emplace();
    request.trusted_params->has_user_activation = true;
    request.trusted_params->isolation_info = net::IsolationInfo::Create(
        net::IsolationInfo::RequestType::kMainFrame, origin, origin,
        net::SiteForCookies::FromOrigin(origin));
    if (answer_with.is_valid()) {
      xrio::GiveAnsweredRedirect(url, answer_with, request);
    }
    return request;
  }

  // Loads `request` through the browser process's own loader factory, and
  // follows its one redirect as a navigation follows one: it removes the
  // client hint and sets it again.
  void Navigate(const network::ResourceRequest& request) {
    network::TestURLLoaderClient client;
    mojo::Remote<network::mojom::URLLoader> loader;
    Partition().GetURLLoaderFactoryForBrowserProcess()->CreateLoaderAndStart(
        loader.BindNewPipeAndPassReceiver(), /*request_id=*/1,
        network::mojom::kURLLoadOptionNone, request, client.CreateRemote(),
        net::MutableNetworkTrafficAnnotationTag(TRAFFIC_ANNOTATION_FOR_TESTS));
    client.RunUntilRedirectReceived();
    network::HttpRequestHeadersUpdateParams update;
    update.removed_headers = {kHint};
    update.modified_headers.SetHeader(kHint, kHintValue);
    loader->FollowRedirect(std::move(update), std::nullopt);
    client.RunUntilComplete();
    EXPECT_EQ(net::OK, client.completion_status().error_code);
  }

  StoragePartition& Partition() {
    return *browser_context_->GetDefaultStoragePartition();
  }

  std::unique_ptr<BrowserTaskEnvironment> task_environment_;
  std::unique_ptr<net::NetworkChangeNotifier> network_change_notifier_;
  std::unique_ptr<TestBrowserContext> browser_context_;
  net::EmbeddedTestServer server_;
  base::Lock lock_;
  std::map<std::string, std::string> received_ GUARDED_BY(lock_);
};

// The redirect the network service answers is followed as one from the
// network: the request after it sends its headers as after the server's own
// redirect, the client hint the navigation sets again after the fetch
// metadata, and nothing of the request it answered is sent.
TEST_F(AnsweredRedirectNetworkTest, FollowsItAsARedirectFromTheNetwork) {
  Navigate(Navigation(server_.GetURL("/redirect"), GURL()));
  Navigate(Navigation(server_.GetURL("/goto"),
                      server_.GetURL("/target?answered")));
  const std::optional<std::string> network = Received("/target?network");
  const std::optional<std::string> answered = Received("/target?answered");
  ASSERT_TRUE(network && answered);
  // Both found, so that a missing header cannot pass as a later one.
  ASSERT_NE(std::string::npos, network->find("Sec-Fetch-Dest:")) << *network;
  ASSERT_NE(std::string::npos, network->find(kHint)) << *network;
  EXPECT_GT(network->find(kHint), network->find("Sec-Fetch-Dest:"))
      << *network;
  EXPECT_EQ(*network, *answered);
  EXPECT_FALSE(Received("/goto"));
}

// Only the chain's first request for the page sent through is answered: a
// redirect that leads back there leads to the network.
TEST_F(AnsweredRedirectNetworkTest, SendsARequestARedirectLedThereOn) {
  network::TestURLLoaderClient client;
  mojo::Remote<network::mojom::URLLoader> loader;
  Partition().GetURLLoaderFactoryForBrowserProcess()->CreateLoaderAndStart(
      loader.BindNewPipeAndPassReceiver(), /*request_id=*/1,
      network::mojom::kURLLoadOptionNone,
      Navigation(server_.GetURL("/goto"), server_.GetURL("/bounce")),
      client.CreateRemote(),
      net::MutableNetworkTrafficAnnotationTag(TRAFFIC_ANNOTATION_FOR_TESTS));
  // The answer, to `/bounce`, then the server's own redirect back to `/goto`.
  for (int redirect = 0; redirect < 2; ++redirect) {
    client.RunUntilRedirectReceived();
    client.ClearHasReceivedRedirect();
    loader->FollowRedirect({}, std::nullopt);
  }
  client.RunUntilComplete();
  EXPECT_EQ(net::OK, client.completion_status().error_code);
  EXPECT_TRUE(Received("/bounce"));
  EXPECT_TRUE(Received("/goto"));
}

// A request its loader has taken the redirect back out of, as it does on
// following a redirect (xrio::FollowedRedirect), goes to the network: only the
// first network loader answers.
TEST_F(AnsweredRedirectNetworkTest, SendsARequestTheRedirectWasTakenFromOn) {
  network::ResourceRequest request =
      Navigation(server_.GetURL("/goto"), server_.GetURL("/target?answered"));
  xrio::FollowedRedirect(request);
  ASSERT_TRUE(request.trusted_params);
  ASSERT_FALSE(request.trusted_params->answered_redirect_from);
  ASSERT_FALSE(request.trusted_params->answered_redirect_to);
  network::TestURLLoaderClient client;
  mojo::Remote<network::mojom::URLLoader> loader;
  Partition().GetURLLoaderFactoryForBrowserProcess()->CreateLoaderAndStart(
      loader.BindNewPipeAndPassReceiver(), /*request_id=*/1,
      network::mojom::kURLLoadOptionNone, request, client.CreateRemote(),
      net::MutableNetworkTrafficAnnotationTag(TRAFFIC_ANNOTATION_FOR_TESTS));
  client.RunUntilComplete();
  EXPECT_EQ(net::OK, client.completion_status().error_code);
  EXPECT_FALSE(client.has_received_redirect());
  EXPECT_TRUE(Received("/goto"));
  EXPECT_FALSE(Received("/target?answered"));
}

// A request that is not a navigation's goes to the network, the redirect in
// its trusted parameters notwithstanding.
TEST_F(AnsweredRedirectNetworkTest, SendsAnyOtherRequestOn) {
  network::ResourceRequest request =
      Navigation(server_.GetURL("/goto"), server_.GetURL("/target?answered"));
  request.mode = network::mojom::RequestMode::kNoCors;
  request.destination = network::mojom::RequestDestination::kScript;
  request.redirect_mode = network::mojom::RedirectMode::kFollow;
  network::TestURLLoaderClient client;
  mojo::Remote<network::mojom::URLLoader> loader;
  Partition().GetURLLoaderFactoryForBrowserProcess()->CreateLoaderAndStart(
      loader.BindNewPipeAndPassReceiver(), /*request_id=*/1,
      network::mojom::kURLLoadOptionNone, request, client.CreateRemote(),
      net::MutableNetworkTrafficAnnotationTag(TRAFFIC_ANNOTATION_FOR_TESTS));
  client.RunUntilComplete();
  EXPECT_EQ(net::OK, client.completion_status().error_code);
  EXPECT_FALSE(client.has_received_redirect());
  EXPECT_TRUE(Received("/goto"));
  EXPECT_FALSE(Received("/target?answered"));
}

// A loader factory that is not trusted, as a renderer's, cannot ask for the
// redirect: the network service refuses a request carrying trusted
// parameters from it, and sends nothing.
TEST_F(AnsweredRedirectNetworkTest, RefusesItFromAnUntrustedFactory) {
  const GURL through = server_.GetURL("/goto");
  const url::Origin origin = url::Origin::Create(through);
  auto params = network::mojom::URLLoaderFactoryParams::New();
  params->process_id =
      network::OriginatingProcessId::renderer(network::RendererProcessId(1));
  params->is_trusted = false;
  params->request_initiator_origin_lock = origin;
  mojo::Remote<network::mojom::URLLoaderFactory> untrusted;
  Partition().GetNetworkContext()->CreateURLLoaderFactory(
      untrusted.BindNewPipeAndPassReceiver(), std::move(params));
  mojo::test::BadMessageObserver bad_message;
  network::TestURLLoaderClient client;
  mojo::Remote<network::mojom::URLLoader> loader;
  untrusted->CreateLoaderAndStart(
      loader.BindNewPipeAndPassReceiver(), /*request_id=*/1,
      network::mojom::kURLLoadOptionNone,
      Navigation(through, server_.GetURL("/target?answered")),
      client.CreateRemote(),
      net::MutableNetworkTrafficAnnotationTag(TRAFFIC_ANNOTATION_FOR_TESTS));
  EXPECT_THAT(bad_message.WaitForBadMessage(), testing::HasSubstr("trusted"));
  base::RunLoop().RunUntilIdle();
  EXPECT_FALSE(Received("/goto"));
  EXPECT_FALSE(Received("/target?answered"));
}

}  // namespace
}  // namespace content

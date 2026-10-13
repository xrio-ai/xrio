// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. The browser answers the account-list request
// itself only when the request would carry no cookie, so these tests hold the
// cookie selection to the request GaiaAuthFetcher builds and to the cookie
// store's real matching, with cookies that the request carries and cookies
// that it does not, and check the account service across the cookie store's
// answer.
#include "xrio/browser/account_list.h"

#include <memory>
#include <optional>
#include <string_view>
#include <utility>

#include "base/dcheck_is_on.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "base/time/time.h"
#include "components/prefs/testing_pref_service.h"
#include "components/signin/internal/identity_manager/account_tracker_service.h"
#include "components/signin/internal/identity_manager/fake_profile_oauth2_token_service.h"
#include "components/signin/internal/identity_manager/gaia_cookie_manager_service.h"
#include "components/signin/public/base/test_signin_client.h"
#include "components/signin/public/identity_manager/accounts_in_cookie_jar_info.h"
#include "google_apis/gaia/gaia_auth_consumer.h"
#include "google_apis/gaia/gaia_auth_fetcher.h"
#include "google_apis/gaia/gaia_urls.h"
#include "google_apis/gaia/google_service_auth_error.h"
#include "net/base/isolation_info.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_constants.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_partition_key.h"
#include "net/cookies/cookie_partition_key_collection.h"
#include "net/url_request/url_request_context.h"
#include "net/url_request/url_request_context_builder.h"
#include "net/url_request/url_request_test_util.h"
#include "services/network/cookie_manager.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/weak_wrapper_shared_url_loader_factory.h"
#include "services/network/session_cleanup_cookie_store.h"
#include "services/network/test/test_cookie_manager.h"
#include "services/network/test/test_url_loader_factory.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace xrio {
namespace {

using AncestorChainBit = net::CookiePartitionKey::AncestorChainBit;

// The URL GaiaAuthFetcher requests, with Chromium's default account origin.
GURL AccountListUrl() {
  return GaiaUrls::GetInstance()->ListAccountsURLWithSource(
      gaia::GaiaSource(gaia::GaiaSource::kChrome).ToString());
}

std::unique_ptr<net::URLRequestContext> CookieContext() {
  return net::CreateTestURLRequestContextBuilder()->Build();
}

std::unique_ptr<network::CookieManager> RealCookieManager(
    net::URLRequestContext& context) {
  return std::make_unique<network::CookieManager>(
      &context, /*first_party_sets_access_delegate=*/nullptr,
      /*session_cleanup_cookie_store=*/nullptr, /*params=*/nullptr);
}

// Stores a cookie as a response from `url` sets it, in `partition`.
bool Store(network::mojom::CookieManager& cookie_manager,
           std::string_view url,
           std::string_view line,
           std::optional<net::CookiePartitionKey> partition = std::nullopt) {
  std::unique_ptr<net::CanonicalCookie> cookie =
      net::CanonicalCookie::CreateForTesting(
          GURL(url), line, base::Time::Now(), net::CookieSourceType::kHTTP,
          /*server_time=*/std::nullopt, partition);
  if (!cookie) {
    return false;
  }
  net::CookieOptions options;
  options.set_include_httponly();
  options.set_same_site_cookie_context(
      net::CookieOptions::SameSiteCookieContext::MakeInclusive());
  base::test::TestFuture<net::CookieAccessResult> set;
  cookie_manager.SetCanonicalCookie(*cookie, GURL(url), options,
                                    set.GetCallback());
  return set.Get().status.IsInclude();
}

class AccountListTest : public testing::Test {
 protected:
  AccountListTest()
      : context_(CookieContext()),
        cookie_manager_(RealCookieManager(*context_)) {}

  void Set(std::string_view url,
           std::string_view line,
           std::optional<net::CookiePartitionKey> partition = std::nullopt) {
    ASSERT_TRUE(Store(*cookie_manager_, url, line, partition)) << line;
  }

  bool Carries() {
    base::test::TestFuture<bool> carries;
    CarriesCookies(*cookie_manager_, AccountListRequest(AccountListUrl()),
                   carries.GetCallback());
    return carries.Get();
  }

 private:
  base::test::TaskEnvironment task_environment_{
      base::test::TaskEnvironment::MainThreadType::IO};
  std::unique_ptr<net::URLRequestContext> context_;
  std::unique_ptr<network::CookieManager> cookie_manager_;
};

// A rebase that changes how GaiaAuthFetcher builds the request fails here,
// before the check could select other cookies than the request carries.
TEST_F(AccountListTest, RequestIsTheFetchersOwn) {
  network::TestURLLoaderFactory loader_factory;
  GaiaAuthConsumer consumer;
  GaiaAuthFetcher fetcher(&consumer, gaia::GaiaSource::kChrome,
                          loader_factory.GetSafeWeakWrapper());
  fetcher.StartListAccounts();
  ASSERT_EQ(loader_factory.NumPending(), 1);
  const network::ResourceRequest& sent =
      loader_factory.GetPendingRequest(0)->request;

  const network::ResourceRequest request = AccountListRequest(AccountListUrl());
  EXPECT_EQ(sent.url, request.url);
  EXPECT_EQ(sent.method, request.method);
  EXPECT_EQ(sent.credentials_mode, request.credentials_mode);
  EXPECT_TRUE(sent.site_for_cookies.IsEquivalent(request.site_for_cookies));
  EXPECT_EQ(sent.request_initiator, request.request_initiator);
  ASSERT_TRUE(sent.trusted_params.has_value());
  EXPECT_TRUE(sent.trusted_params->isolation_info.IsEqualForTesting(
      request.trusted_params->isolation_info));
}

TEST_F(AccountListTest, AnEmptyJarCarriesNone) {
  EXPECT_FALSE(Carries());
}

TEST_F(AccountListTest, CarriesAGoogleSignInCookie) {
  Set("https://accounts.google.com/",
      "SAPISID=fixture; Domain=.google.com; Path=/; Secure; HttpOnly; "
      "SameSite=None");
  EXPECT_TRUE(Carries());
}

TEST_F(AccountListTest, CarriesAnyCookieOfTheAccountOrigin) {
  Set("https://www.google.com/", "NID=fixture; Domain=.google.com; Path=/");
  EXPECT_TRUE(Carries());
}

// The browser sends the request as the account origin's own site, so even
// SameSite=Strict cookies go with the POST.
TEST_F(AccountListTest, CarriesStrictCookies) {
  Set("https://accounts.google.com/",
      "strict=fixture; Path=/; Secure; SameSite=Strict");
  EXPECT_TRUE(Carries());
}

TEST_F(AccountListTest, CarriesCookiesOfItsOwnPartition) {
  Set("https://accounts.google.com/",
      "__Host-partitioned=fixture; Path=/; Secure; Partitioned",
      net::CookiePartitionKey::FromURLForTesting(GURL("https://google.com"),
                                                 AncestorChainBit::kSameSite));
  EXPECT_TRUE(Carries());
}

TEST_F(AccountListTest, CarriesNoneOfTheCookiesItWouldNotSend) {
  // Another site's, another host's, another path's, and the account origin's
  // own in partitions the request does not read.
  Set("https://example.com/", "other=fixture; Path=/; Secure; SameSite=None");
  Set("https://mail.google.com/", "host=fixture; Path=/; Secure");
  Set("https://www.google.com/",
      "path=fixture; Domain=.google.com; Path=/search; Secure");
  Set("https://accounts.google.com/",
      "__Host-cross=fixture; Path=/; Secure; Partitioned",
      net::CookiePartitionKey::FromURLForTesting(GURL("https://google.com"),
                                                 AncestorChainBit::kCrossSite));
  Set("https://accounts.google.com/",
      "__Host-embedded=fixture; Path=/; Secure; Partitioned",
      net::CookiePartitionKey::FromURLForTesting(GURL("https://example.com")));
  EXPECT_FALSE(Carries());
}

// A cookie manager whose network service went away drops the question.
TEST_F(AccountListTest, ACookieManagerThatDropsTheQuestionCountsAsCarrying) {
  network::TestCookieManager silent;
  base::test::TestFuture<bool> carries;
  CarriesCookies(silent, AccountListRequest(AccountListUrl()),
                 carries.GetCallback());
  EXPECT_TRUE(carries.Get());
}

// Holds the account service's question until the test answers that the jar
// has no cookie for the request.
class HeldCookieManager : public network::TestCookieManager {
 public:
  void GetCookieList(
      const GURL& url,
      const net::CookieOptions& cookie_options,
      const net::CookiePartitionKeyCollection& cookie_partition_key_collection,
      GetCookieListCallback callback) override {
    held_ = std::move(callback);
  }

  bool holding() const { return !held_.is_null(); }
  void AnswerNone() { std::move(held_).Run({}, {}); }

 private:
  GetCookieListCallback held_;
};

// The account service across the cookie store's answer, built as the
// regular profile's IdentityManager builds it, with its network faked.
class AccountListServiceTest : public testing::Test {
 protected:
  AccountListServiceTest() : context_(CookieContext()) {
    // The account services read these preferences as they are built.
    AccountTrackerService::RegisterPrefs(prefs_.registry());
    GaiaCookieManagerService::RegisterPrefs(prefs_.registry());
    client_ = std::make_unique<TestSigninClient>(&prefs_);
    accounts_ =
        std::make_unique<AccountTrackerService>(&prefs_, base::FilePath());
    tokens_ = std::make_unique<FakeProfileOAuth2TokenService>(&prefs_);
  }

  // Starts the service on `cookie_manager`, which the client then owns.
  void Start(std::unique_ptr<network::mojom::CookieManager> cookie_manager) {
    client_->set_cookie_manager(std::move(cookie_manager));
    service_ = std::make_unique<GaiaCookieManagerService>(
        accounts_.get(), tokens_.get(), client_.get());
    service_->SetGaiaAccountsInCookieUpdatedCallback(base::BindRepeating(
        [](int* updates, const signin::AccountsInCookieJarInfo&,
           const GoogleServiceAuthError& error) {
          EXPECT_EQ(error.state(), GoogleServiceAuthError::NONE);
          ++*updates;
        },
        &updates_));
  }

  // Starts the service on a cookie manager that holds its question.
  HeldCookieManager& StartHeld() {
    auto held = std::make_unique<HeldCookieManager>();
    HeldCookieManager& cookie_manager = *held;
    Start(std::move(held));
    return cookie_manager;
  }

  int Requests() { return client_->GetTestURLLoaderFactory()->NumPending(); }

  base::test::TaskEnvironment task_environment_{
      base::test::TaskEnvironment::MainThreadType::IO};
  std::unique_ptr<net::URLRequestContext> context_;
  TestingPrefServiceSimple prefs_;
  std::unique_ptr<TestSigninClient> client_;
  std::unique_ptr<AccountTrackerService> accounts_;
  std::unique_ptr<FakeProfileOAuth2TokenService> tokens_;
  std::unique_ptr<GaiaCookieManagerService> service_;
  int updates_ = 0;
};

TEST_F(AccountListServiceTest, ListsAJarWithoutCookiesWithoutAsking) {
  Start(RealCookieManager(*context_));
  service_->TriggerListAccounts();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(Requests(), 0);
  EXPECT_EQ(updates_, 1);
  const signin::AccountsInCookieJarInfo list =
      service_->GetCachedListAccounts();
  EXPECT_TRUE(list.AreAccountsFresh());
  EXPECT_TRUE(list.GetAllAccounts().empty());
}

TEST_F(AccountListServiceTest, AsksWhenTheJarHoldsACookie) {
  std::unique_ptr<network::CookieManager> cookie_manager =
      RealCookieManager(*context_);
  ASSERT_TRUE(Store(*cookie_manager, "https://accounts.google.com/",
                    "SAPISID=fixture; Domain=.google.com; Path=/; Secure"));
  Start(std::move(cookie_manager));
  service_->TriggerListAccounts();
  task_environment_.RunUntilIdle();
  ASSERT_EQ(Requests(), 1);
  EXPECT_EQ(
      client_->GetTestURLLoaderFactory()->GetPendingRequest(0)->request.url,
      AccountListUrl());
  EXPECT_EQ(updates_, 0);
  EXPECT_FALSE(service_->GetCachedListAccounts().AreAccountsFresh());
}

TEST_F(AccountListServiceTest, CancellingDropsAHeldAnswer) {
  HeldCookieManager& cookie_manager = StartHeld();
  service_->TriggerListAccounts();
  ASSERT_TRUE(cookie_manager.holding());
  service_->CancelAll();
  cookie_manager.AnswerNone();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(Requests(), 0);
  EXPECT_EQ(updates_, 0);
  EXPECT_FALSE(service_->GetCachedListAccounts().AreAccountsFresh());
}

// The one path that takes a pending account list off the queue while the
// service lives: setting accounts while sign-in cookies are not allowed, which
// fails a DCHECK on the way, so only builds without DCHECKs get past it, and
// only they build this case. In Chrome, it resets the fetcher, which drops the
// list's reply.
#if !DCHECK_IS_ON()
TEST_F(AccountListServiceTest, DropsAHeldAnswerForARequestThatHasGone) {
  HeldCookieManager& cookie_manager = StartHeld();
  service_->TriggerListAccounts();
  ASSERT_TRUE(cookie_manager.holding());
  client_->set_are_signin_cookies_allowed(false);
  service_->SetAccountsInCookie(
      gaia::MultiloginMode::MULTILOGIN_UPDATE_COOKIE_ACCOUNTS_ORDER, {},
      gaia::GaiaSource::kChrome, base::DoNothing());
  cookie_manager.AnswerNone();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(updates_, 0);
  EXPECT_FALSE(service_->GetCachedListAccounts().AreAccountsFresh());
}
#endif  // !DCHECK_IS_ON()

}  // namespace
}  // namespace xrio

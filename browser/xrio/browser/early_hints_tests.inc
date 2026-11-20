// SPDX-License-Identifier: AGPL-3.0-only
// Included by content/browser/loader/navigation_url_loader_impl_unittest.cc,
// for its fixture, which loads in browser_context_.
#include "xrio/browser/session_context.h"

namespace content {
namespace {

// A 103 naming a script to preload and an origin to preconnect to, as a site
// sends it before its final response.
network::mojom::EarlyHintsPtr XrioEarlyHints() {
  auto hints = network::mojom::EarlyHints::New();
  hints->headers = network::mojom::ParsedHeaders::New();
  for (const auto rel : {network::mojom::LinkRelAttribute::kPreload,
                         network::mojom::LinkRelAttribute::kPreconnect}) {
    hints->headers->link_headers.push_back(network::mojom::LinkHeader::New(
        GURL("https://example.com/script.js"), rel,
        network::mojom::LinkAsAttribute::kScript,
        network::mojom::CrossOriginAttribute::kUnspecified,
        network::mojom::FetchPriorityAttribute::kAuto,
        /*mime_type=*/std::nullopt));
  }
  hints->ip_address_space = network::mojom::IPAddressSpace::kLoopback;
  return hints;
}

}  // namespace

// In a context that ignores Early Hints, an HTTP(S) navigation in a main
// frame, which Chrome would act on, acts on no 103: the loader asks its
// delegate for no Early Hints manager, which TestNavigationURLLoaderDelegate
// refuses with NOTREACHED, and makes none.
TEST_F(NavigationURLLoaderImplTest,
       XrioEarlyHintsIgnoredInContextThatIgnoresThem) {
  xrio::SetIgnoresEarlyHints(*browser_context_, true);
  TestNavigationURLLoaderDelegate delegate;
  for (const char* url : {"https://example.com/", "http://example.com/"}) {
    auto loader = CreateTestLoader(GURL(url), std::string(), "GET", &delegate);
    static_cast<network::mojom::URLLoaderClient*>(loader.get())
        ->OnReceiveEarlyHints(XrioEarlyHints());
    EXPECT_FALSE(loader->HasEarlyHintsManagerForTesting()) << url;
  }
}

// A context acts on Early Hints until it is told otherwise, the setting is its
// own, and turning it off again restores Chrome's behavior.
TEST_F(NavigationURLLoaderImplTest, XrioEarlyHintsSettingIsPerContext) {
  EXPECT_FALSE(xrio::IgnoresEarlyHints(*browser_context_));
  xrio::SetIgnoresEarlyHints(*browser_context_, true);
  EXPECT_TRUE(xrio::IgnoresEarlyHints(*browser_context_));
  TestBrowserContext other;
  EXPECT_FALSE(xrio::IgnoresEarlyHints(other));
  xrio::SetIgnoresEarlyHints(*browser_context_, false);
  EXPECT_FALSE(xrio::IgnoresEarlyHints(*browser_context_));
}

}  // namespace content

// SPDX-License-Identifier: AGPL-3.0-only
// Which navigations the browser answers the first request of, and skips
// Chrome's preconnects for: the one Xrio.navigateThrough starts, and no other.
#include <memory>

#include "content/public/browser/reload_type.h"
#include "content/public/test/mock_navigation_handle.h"
#include "content/test/test_render_view_host.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/base/page_transition_types.h"
#include "url/gurl.h"
#include "xrio/browser/session_context.h"

namespace content {
namespace {

// Google's redirecting page, as the Engine's arrival is sent through it.
constexpr char kThrough[] = "https://www.google.com/goto?url=https://a.test/";
constexpr char kTo[] = "https://a.test/";

class AnsweredRedirectTest : public RenderViewHostImplTestHarness {
 protected:
  // The navigation Page.navigate starts for Xrio.navigateThrough: the page's
  // main frame's, browser-initiated, from DevTools, to the page sent through.
  std::unique_ptr<MockNavigationHandle> SentThrough() {
    auto navigation = std::make_unique<MockNavigationHandle>(web_contents());
    navigation->set_url(GURL(kThrough));
    navigation->set_is_renderer_initiated(false);
    navigation->set_page_transition(ui::PageTransitionFromInt(
        ui::PAGE_TRANSITION_TYPED | ui::PAGE_TRANSITION_FROM_API));
    return navigation;
  }

  static xrio::AnsweredRedirect Redirect() {
    return {GURL(kThrough), GURL(kTo)};
  }
};

TEST_F(AnsweredRedirectTest, TheNavigationSentThroughKeepsItsRedirect) {
  auto navigation = SentThrough();
  {
    xrio::ScopedAnsweredRedirect answered(*web_contents(), Redirect());
    const xrio::AnsweredRedirect* redirect =
        xrio::AnsweredRedirectOf(*navigation);
    ASSERT_TRUE(redirect);
    EXPECT_EQ(GURL(kThrough), redirect->from);
    EXPECT_EQ(GURL(kTo), redirect->to);
  }
  // Given as it started, it keeps the redirect: asked again once the scope has
  // ended, as after the page's beforeunload.
  ASSERT_TRUE(xrio::AnsweredRedirectOf(*navigation));
  EXPECT_EQ(GURL(kTo), xrio::AnsweredRedirectOf(*navigation)->to);
  // A navigation started after the scope has none.
  EXPECT_FALSE(xrio::AnsweredRedirectOf(*SentThrough()));
}

TEST_F(AnsweredRedirectTest, NoOtherNavigationHasIt) {
  {
    SCOPED_TRACE("the same, started outside the scope");
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*SentThrough()));
  }
  // Every other case inside the scope, so that only what the case changes
  // keeps the redirect from it.
  xrio::ScopedAnsweredRedirect answered(*web_contents(), Redirect());
  {
    SCOPED_TRACE("to another page than the one sent through");
    auto navigation = SentThrough();
    navigation->set_url(GURL("https://www.google.com/search?q=rivers"));
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*navigation));
  }
  {
    SCOPED_TRACE("a page's own link");
    auto navigation = SentThrough();
    navigation->set_is_renderer_initiated(true);
    navigation->set_page_transition(ui::PAGE_TRANSITION_LINK);
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*navigation));
  }
  {
    SCOPED_TRACE("not from DevTools");
    auto navigation = SentThrough();
    navigation->set_page_transition(ui::PAGE_TRANSITION_TYPED);
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*navigation));
  }
  {
    SCOPED_TRACE("a reload");
    auto navigation = SentThrough();
    navigation->set_reload_type(ReloadType::NORMAL);
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*navigation));
  }
  {
    SCOPED_TRACE("in a frame");
    auto navigation = SentThrough();
    navigation->set_is_in_primary_main_frame(false);
    EXPECT_FALSE(xrio::AnsweredRedirectOf(*navigation));
  }
}

}  // namespace
}  // namespace content

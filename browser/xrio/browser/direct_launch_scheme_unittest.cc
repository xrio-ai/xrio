// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. Which page ends its renderer for a
// direct-launch address that reaches the browser with the page's document as
// its initiator. tests/parity/DirectLaunchScheme.test.ts reaches the same
// check through a server's redirect; this holds the decision for every kind
// of page, and for addresses no redirect case tries.
#include "xrio/browser/direct_launch_scheme.h"

#include <memory>
#include <optional>
#include <utility>

#include "content/public/browser/site_instance.h"
#include "content/public/test/test_browser_context.h"
#include "content/test/test_render_view_host.h"
#include "content/test/test_web_contents.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"

namespace content {
namespace {

constexpr char kGoogleChromeAddress[] = "google-chrome://example.com/path";
constexpr char kChromiumAddress[] = "chromium://example.com/path";
constexpr char kWebAddress[] = "https://example.com/path";
constexpr char kMailAddress[] = "mailto:someone@example.com";

// A Session's context, with its settings attached before any page exists in
// it, presenting a Persona or, with none, the machine.
std::unique_ptr<TestBrowserContext> CreateSessionContext(bool with_persona) {
  std::optional<xrio::AdmittedPersona> admitted;
  if (with_persona) {
    xrio::Persona persona;
    persona.id = "direct-launch";
    admitted = xrio::AdmittedPersona{std::move(persona),
                                     xrio::SessionWindowGeometry()};
  }
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    std::move(admitted), std::nullopt, std::nullopt));
  return context;
}

class DirectLaunchSchemeTest : public RenderViewHostImplTestHarness {
 protected:
  std::unique_ptr<TestWebContents> CreatePage(BrowserContext* context) {
    return TestWebContents::Create(context, SiteInstance::Create(context));
  }
};

// A page whose renderer registers google-chrome: in place of chromium: ends
// that renderer for a google-chrome: address, and lets every other go on,
// chromium: among them.
TEST_F(DirectLaunchSchemeTest, APersonaPageEndsItsRendererForGoogleChrome) {
  const auto context = CreateSessionContext(/*with_persona=*/true);
  const auto page = CreatePage(context.get());
  EXPECT_FALSE(xrio::HasBuildDirectLaunchScheme(page.get()));
  // Chromium's check takes every address of its scheme, whatever follows the
  // scheme: its extraction accepts "scheme:" and "scheme://" before anything,
  // and it ends the renderer before it looks at the inner address.
  for (const char* address :
       {kGoogleChromeAddress, "google-chrome:", "google-chrome://",
        "google-chrome:not an address", "GOOGLE-CHROME:https://example.com/"}) {
    EXPECT_TRUE(xrio::IsRefusedByPageRenderer(page.get(), GURL(address)))
        << address;
  }
  for (const char* address : {kChromiumAddress, kWebAddress, kMailAddress}) {
    EXPECT_FALSE(xrio::IsRefusedByPageRenderer(page.get(), GURL(address)))
        << address;
  }
}

// A page that keeps the build's scheme, chromium:, is left to Chromium's own
// check of that scheme: nothing here ends its renderer, for google-chrome:
// either, which its renderer lets through as Chromium's does.
TEST_F(DirectLaunchSchemeTest, OtherPagesKeepTheBuildsOwnCheck) {
  const auto without_persona = CreateSessionContext(/*with_persona=*/false);
  const auto session_page = CreatePage(without_persona.get());
  for (WebContents* page : {static_cast<WebContents*>(web_contents()),
                            static_cast<WebContents*>(session_page.get()),
                            static_cast<WebContents*>(nullptr)}) {
    EXPECT_TRUE(xrio::HasBuildDirectLaunchScheme(page));
    for (const char* address :
         {kGoogleChromeAddress, kChromiumAddress, kWebAddress, kMailAddress}) {
      EXPECT_FALSE(xrio::IsRefusedByPageRenderer(page, GURL(address)))
          << address;
    }
  }
}

}  // namespace
}  // namespace content

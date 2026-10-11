// SPDX-License-Identifier: AGPL-3.0-only
// Included by content_unittests, after the Aura WebContents view's own tests:
// the browser's layout sizes a tab's page through that view.
#include <memory>
#include <optional>

#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "content/browser/renderer_host/render_widget_host_impl.h"
#include "content/browser/web_contents/web_contents_impl.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/test/navigation_simulator.h"
#include "content/test/test_render_frame_host.h"
#include "content/test/test_render_view_host.h"
#include "content/test/test_web_contents.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/mojom/frame/fullscreen.mojom.h"
#include "third_party/blink/public/mojom/frame/user_activation_update_types.mojom.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/session_window.h"
#include "xrio/browser/window_geometry.h"

namespace content {
namespace {

// The Windows laptop that Chrome 154 was measured on: a 2560x1600 panel with
// a 48-pixel taskbar at the bottom, at a display scale, signed in at
// `system_scale` when given.
xrio::Persona MeasuredPersona(double scale,
                              std::optional<double> system_scale,
                              xrio::PersonaWindow window) {
  xrio::Persona persona;
  persona.operating_system = {.name = "windows",
                              .platform_version = "19.0.0",
                              .architecture = "x86",
                              .bitness = "64"};
  const double width = scale == 1 ? 2560 : scale == 1.25 ? 2048 : 1707;
  const double height = scale == 1 ? 1600 : scale == 1.25 ? 1280 : 1067;
  persona.display = {.width = width,
                     .height = height,
                     .available_width = width,
                     .available_height = height - 48,
                     .color_depth = 24,
                     .pixel_depth = 24,
                     .device_pixel_ratio = scale,
                     .system_scale = system_scale,
                     .color_gamut = "srgb"};
  persona.window = std::move(window);
  return persona;
}

xrio::PersonaWindow Maximized(bool bookmarks_bar) {
  return xrio::PersonaWindowMaximized{.state = "maximized",
                                      .bookmarks_bar = bookmarks_bar};
}

xrio::PersonaWindow Restored(int x,
                             int y,
                             int width,
                             int height,
                             bool bookmarks_bar = false) {
  return xrio::PersonaWindowNormal{.state = "normal",
                                   .bookmarks_bar = bookmarks_bar,
                                   .x = static_cast<double>(x),
                                   .y = static_cast<double>(y),
                                   .width = static_cast<double>(width),
                                   .height = static_cast<double>(height)};
}

struct MeasuredWindow {
  const char* name;
  xrio::Persona persona;
  // What the page read: screenX, screenY, outerWidth and outerHeight.
  gfx::Rect bounds;
  // The page on the screen. Its size in DIPs is the whole part of the
  // measured visual viewport of a page that does not scroll, its device
  // pixels over the scale. Its origin, below the toolbars at the client
  // area's, follows from the same arithmetic but was not measured.
  gfx::Rect page;
};

TEST(SessionWindowGeometryTest, LaysOutWindowsAsChromeOnWindowsReportedThem) {
  const MeasuredWindow windows[] = {
      {"100% maximized", MeasuredPersona(1, 1.5, Maximized(false)),
       gfx::Rect(3, 3, 2554, 1546), gfx::Rect(0, 87, 2560, 1465)},
      {"100% maximized, bookmarks", MeasuredPersona(1, 1.5, Maximized(true)),
       gfx::Rect(3, 3, 2554, 1546), gfx::Rect(0, 121, 2560, 1431)},
      {"125% maximized", MeasuredPersona(1.25, 1.5, Maximized(false)),
       gfx::Rect(2, 2, 2046, 1230), gfx::Rect(0, 87, 2048, 1145)},
      {"125% maximized, bookmarks", MeasuredPersona(1.25, 1.5, Maximized(true)),
       gfx::Rect(2, 2, 2046, 1230), gfx::Rect(0, 121, 2048, 1111)},
      {"150% maximized", MeasuredPersona(1.5, std::nullopt, Maximized(false)),
       gfx::Rect(0, 0, 1707, 1019), gfx::Rect(0, 87, 1707, 932)},
      {"150% maximized, bookmarks",
       MeasuredPersona(1.5, std::nullopt, Maximized(true)),
       gfx::Rect(0, 0, 1707, 1019), gfx::Rect(0, 121, 1707, 898)},
      {"100% restored", MeasuredPersona(1, 1.5, Restored(798, 24, 1054, 1003)),
       gfx::Rect(798, 24, 1054, 1003), gfx::Rect(806, 111, 1038, 908)},
      {"100% restored, bookmarks",
       MeasuredPersona(1, 1.5, Restored(798, 24, 1054, 1003, true)),
       gfx::Rect(798, 24, 1054, 1003), gfx::Rect(806, 145, 1038, 874)},
      // Two windows one device pixel apart read alike, yet lay the page out
      // one DIP apart; the third reads one pixel wider.
      {"150% restored, 1580 pixels",
       MeasuredPersona(1.5, std::nullopt, Restored(798, 18, 1580, 1447)),
       gfx::Rect(532, 12, 1054, 965), gfx::Rect(539, 99, 1039, 871)},
      {"150% restored, 1581 pixels",
       MeasuredPersona(1.5, std::nullopt, Restored(798, 18, 1581, 1447)),
       gfx::Rect(532, 12, 1054, 965), gfx::Rect(539, 99, 1040, 871)},
      {"150% restored, 1582 pixels",
       MeasuredPersona(1.5, std::nullopt, Restored(798, 18, 1582, 1447)),
       gfx::Rect(532, 12, 1055, 965), gfx::Rect(539, 99, 1040, 871)},
  };
  for (const auto& window : windows) {
    SCOPED_TRACE(window.name);
    const auto geometry = xrio::ComputeSessionWindow(window.persona);
    ASSERT_TRUE(geometry.has_value()) << geometry.error();
    EXPECT_EQ(geometry->windowed.bounds, window.bounds);
    EXPECT_EQ(geometry->windowed.page, window.page);
  }
}

TEST(SessionWindowGeometryTest, FullscreenCoversTheScreen) {
  // Entered from a restored window, the window is the screen.
  const auto restored = xrio::ComputeSessionWindow(
      MeasuredPersona(1, 1.5, Restored(798, 24, 1054, 1003)));
  ASSERT_TRUE(restored.has_value());
  EXPECT_EQ(restored->fullscreen,
            (xrio::WindowGeometry{gfx::Rect(0, 0, 2560, 1600),
                                  gfx::Rect(0, 0, 2560, 1600)}));
  // Entered from maximized, Windows keeps the window zoomed, and Chrome
  // still takes the frame off its bounds.
  const auto maximized = xrio::ComputeSessionWindow(
      MeasuredPersona(1.5, std::nullopt, Maximized(false)));
  ASSERT_TRUE(maximized.has_value());
  EXPECT_EQ(maximized->fullscreen,
            (xrio::WindowGeometry{gfx::Rect(7, 7, 1693, 1053),
                                  gfx::Rect(0, 0, 1707, 1067)}));
}

TEST(SessionWindowGeometryTest, OtherSystemsHaveNoInvisibleFrame) {
  xrio::Persona mac =
      MeasuredPersona(1, std::nullopt, Restored(240, 120, 2560, 1720, true));
  mac.operating_system.name = "macos";
  mac.display = {.width = 1512,
                 .height = 982,
                 .available_width = 1512,
                 .available_height = 944,
                 .available_top = 25,
                 .color_depth = 24,
                 .pixel_depth = 24,
                 .device_pixel_ratio = 2,
                 .color_gamut = "p3"};
  const auto geometry = xrio::ComputeSessionWindow(mac);
  ASSERT_TRUE(geometry.has_value());
  EXPECT_EQ(geometry->windowed,
            (xrio::WindowGeometry{
                gfx::Rect(120, 60, 1280, 860),
                gfx::Rect(120, 60 + 87 + 34, 1280, 860 - 87 - 34)}));
  EXPECT_EQ(geometry->fullscreen.bounds, gfx::Rect(0, 0, 1512, 982));
}

TEST(SessionWindowGeometryTest, RefusesWhatItCannotLayOutExactly) {
  struct Refusal {
    xrio::Persona persona;
    std::string_view error;
  };
  xrio::Persona scaled = MeasuredPersona(1.5, std::nullopt, Maximized(false));
  scaled.display.device_pixel_ratio = 1.75;
  xrio::Persona signed_in = MeasuredPersona(1.5, 2, Maximized(false));
  // At half a device pixel per CSS pixel, the 1280 device pixels 2561 CSS
  // pixels enclose read back as 2560.
  xrio::Persona fractional = MeasuredPersona(1, std::nullopt, Maximized(false));
  fractional.operating_system.name = "macos";
  fractional.display.device_pixel_ratio = 0.5;
  fractional.display.width = fractional.display.available_width = 2561;
  const Refusal refusals[] = {
      {scaled,
       "display/devicePixelRatio: Chrome's window frame on Windows is "
       "measured at 100%, 125% and 150% only"},
      {signed_in,
       "display/systemScale: Chrome's window frame on Windows is measured at "
       "100%, 125% and 150% only"},
      {MeasuredPersona(1, std::nullopt, Restored(0, 0, 400, 90)),
       "window: leaves no room for the page below Chrome's toolbars"},
      {fractional,
       "display: the screen and work area do not read back from the device "
       "pixels they enclose at devicePixelRatio"},
  };
  for (const auto& refusal : refusals) {
    const auto geometry = xrio::ComputeSessionWindow(refusal.persona);
    ASSERT_FALSE(geometry.has_value());
    EXPECT_EQ(geometry.error(), refusal.error);
  }
}

// Grants fullscreen at once, as a browser window does on request.
class FullscreenDelegate final : public WebContentsDelegate {
 public:
  void EnterFullscreenModeForTab(
      RenderFrameHost* requesting_frame,
      const blink::mojom::FullscreenOptions& options) override;
  void ExitFullscreenModeForTab(WebContents* web_contents) override;
  bool IsFullscreenForTabOrPending(const WebContents* web_contents) override;

 private:
  raw_ptr<WebContents> fullscreen_ = nullptr;
};

void FullscreenDelegate::EnterFullscreenModeForTab(
    RenderFrameHost* requesting_frame,
    const blink::mojom::FullscreenOptions& options) {
  fullscreen_ = WebContents::FromRenderFrameHost(requesting_frame);
}

void FullscreenDelegate::ExitFullscreenModeForTab(WebContents* web_contents) {
  fullscreen_ = nullptr;
}

bool FullscreenDelegate::IsFullscreenForTabOrPending(
    const WebContents* web_contents) {
  return web_contents == fullscreen_;
}

class SessionWindowTest : public RenderViewHostImplTestHarness {
 protected:
  // The 150% restored window 1581 device pixels wide.
  static xrio::Persona Session() {
    return MeasuredPersona(1.5, std::nullopt, Restored(798, 18, 1581, 1447));
  }

  void SetUp() override;

  void AttachSession() {
    xrio::SessionSettings::Attach(
        *browser_context(),
        std::make_unique<xrio::SessionSettings>(Session(), window_,
                                                std::nullopt, std::nullopt));
  }

  // Lays the tab out at a size, as the browser window's layout does.
  void LayOut(const gfx::Size& size) {
    contents()->GetNativeView()->SetBounds(gfx::Rect(size));
  }

  gfx::Size PageSize() {
    return contents()->GetRenderWidgetHostView()->GetViewBounds().size();
  }

  gfx::Rect Bounds() {
    return xrio::GetSessionWindowBounds(main_test_rfh()->GetRenderWidgetHost(),
                                        gfx::Rect(1, 2, 3, 4));
  }

  // The page's place on the screen, at a native size of 7x8.
  gfx::Rect PageBounds() {
    return xrio::GetSessionPageBounds(main_test_rfh()->GetRenderWidgetHost(),
                                      gfx::Rect(5, 6, 7, 8));
  }

  xrio::SessionWindowGeometry window_;
};

void SessionWindowTest::SetUp() {
  RenderViewHostImplTestHarness::SetUp();
  window_ = xrio::ComputeSessionWindow(Session()).value();
}

TEST_F(SessionWindowTest, SessionTabsLayOutAtTheSessionsPageSize) {
  LayOut(gfx::Size(800, 600));
  EXPECT_EQ(PageSize(), gfx::Size(800, 600));
  EXPECT_EQ(Bounds(), gfx::Rect(1, 2, 3, 4));
  EXPECT_EQ(PageBounds(), gfx::Rect(5, 6, 7, 8));

  AttachSession();
  LayOut(gfx::Size(801, 601));
  EXPECT_EQ(PageSize(), window_.windowed.page.size());
  EXPECT_EQ(Bounds(), window_.windowed.bounds);
  EXPECT_EQ(PageBounds(),
            gfx::Rect(window_.windowed.page.origin(), gfx::Size(7, 8)));

  // A cross-site navigation's new main frame view takes the same size.
  NavigationSimulator::NavigateAndCommitFromBrowser(contents(),
                                                    GURL("https://a.test/"));
  NavigationSimulator::NavigateAndCommitFromBrowser(contents(),
                                                    GURL("https://b.test/"));
  EXPECT_EQ(PageSize(), window_.windowed.page.size());
  EXPECT_EQ(Bounds(), window_.windowed.bounds);
}

TEST_F(SessionWindowTest, ExplicitSizesKeepPrecedence) {
  AttachSession();
  LayOut(gfx::Size(800, 600));
  EXPECT_TRUE(contents()->SetDeviceEmulationSize(gfx::Size(400, 300)));
  EXPECT_EQ(PageSize(), gfx::Size(400, 300));
  contents()->ClearDeviceEmulationSize();
  EXPECT_EQ(PageSize(), window_.windowed.page.size());
}

TEST_F(SessionWindowTest, FullscreenChangesBeforeTheNativeTransition) {
  AttachSession();
  FullscreenDelegate delegate;
  contents()->SetDelegate(&delegate);
  NavigationSimulator::NavigateAndCommitFromBrowser(contents(),
                                                    GURL("https://a.test/"));
  LayOut(gfx::Size(800, 600));
  ASSERT_TRUE(main_test_rfh()->frame_tree_node()->UpdateUserActivationState(
      blink::mojom::UserActivationUpdateType::kNotifyActivation,
      blink::mojom::UserActivationNotificationType::kTest));

  main_test_rfh()->EnterFullscreen(blink::mojom::FullscreenOptions::New(),
                                   base::DoNothing());
  ASSERT_TRUE(contents()->IsFullscreen());
  EXPECT_EQ(PageSize(), window_.fullscreen.page.size());
  EXPECT_EQ(Bounds(), window_.fullscreen.bounds);
  EXPECT_EQ(PageBounds(),
            gfx::Rect(window_.fullscreen.page.origin(), gfx::Size(7, 8)));
  // The window's native transition follows, in any order.
  LayOut(gfx::Size(1920, 1080));
  EXPECT_EQ(PageSize(), window_.fullscreen.page.size());

  // The browser leaves fullscreen, resizing its window before it tells the
  // page; the page returns to its window either way.
  LayOut(gfx::Size(800, 600));
  contents()->ExitFullscreen(/*will_cause_resize=*/true);
  EXPECT_EQ(PageSize(), window_.windowed.page.size());
  EXPECT_EQ(Bounds(), window_.windowed.bounds);
  LayOut(gfx::Size(801, 601));
  EXPECT_EQ(PageSize(), window_.windowed.page.size());
  contents()->SetDelegate(nullptr);
}

}  // namespace
}  // namespace content

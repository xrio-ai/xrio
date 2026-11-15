// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/window_geometry.h"

#include <optional>
#include <variant>

#include "base/check.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/transform.h"

namespace xrio {
namespace {

// Chrome's toolbars above the page in its default layout, in DIPs: the tab
// strip, the toolbar and the separator below them, and the bookmarks bar when
// it shows. Chrome on Windows measured the same at 100%, 125% and 150%, and
// Chrome on Linux above a maximized window's page under GNOME and Cinnamon.
constexpr int kToolbarsHeight = 87;
constexpr int kBookmarksBarHeight = 34;

// How much more of Chrome's frame on Linux lies below the page than at each
// side, in DIPs: Chrome under GNOME drew the GTK theme's window frame, whose
// thickness it takes from the theme's drawn shadow (WindowFrameProviderGtk),
// and the page sat 3 DIPs higher than a frame as deep below the page as at
// each side would put it. That the shadow falls lower is the measurement's,
// not traced to the theme.
constexpr int kLinuxFrameDropBelowPage = 3;

// The invisible resize frame Windows gives a window with a caption, in device
// pixels: SM_CXSIZEFRAME plus SM_CXPADDEDBORDER at the scale's DPI, measured
// with GetSystemMetricsForDpi at 96, 120 and 144 DPI only.
std::optional<int> WindowsFrame(double scale) {
  if (scale == 1) {
    return 8;
  }
  if (scale == 1.25) {
    return 9;
  }
  if (scale == 1.5) {
    return 11;
  }
  return std::nullopt;
}

// ScreenWin::ScreenToDIPRect on the one display, whose device-pixel and DIP
// origins are both its corner: the origin rounded, the size enclosed.
gfx::Rect ToDips(const gfx::Rect& device_pixels, float scale) {
  const float inverse = 1.0f / scale;
  return gfx::Rect(gfx::ToRoundedPoint(gfx::ScalePoint(
                       gfx::PointF(device_pixels.origin()), inverse)),
                   gfx::ScaleToEnclosingRect(device_pixels, inverse).size());
}

// The root window's size, which Aura derives from the client area's device
// pixels through the inverse of its scale transform, enclosed.
gfx::Size ClientSizeInDips(const gfx::Size& device_pixels, float scale) {
  gfx::Transform transform;
  transform.Scale(scale, scale);
  return transform.InverseOrIdentity().MapRect(gfx::Rect(device_pixels)).size();
}

// The page on the screen: below the toolbars in the root window, whose origin
// Aura places by converting the client area's like the window's.
gfx::Rect PageInDips(const gfx::Rect& client_pixels,
                     float scale,
                     int toolbars) {
  gfx::Rect page(ToDips(client_pixels, scale).origin(),
                 ClientSizeInDips(client_pixels.size(), scale));
  page.Inset(gfx::Insets::TLBR(toolbars, 0, 0, 0));
  return page;
}

gfx::Rect ToRect(double x, double y, double width, double height) {
  return gfx::Rect(static_cast<int>(x), static_cast<int>(y),
                   static_cast<int>(width), static_cast<int>(height));
}

// Chrome on Linux draws its own frame, which the desktop's theme sizes, and
// gets a restored window's place and size in DIPs. Wayland tells it no
// position, so it reports a window there at 0,0. Pages read the window as it
// is, and the page as the window less the frame.
//
// Where the page sits in the frame is where Chrome under GNOME put it, as a
// mouse event's screen position less its page position showed under Wayland
// at a scale of 1.25 and XWayland at 2: the frame's sides split evenly, below
// the page one side and kLinuxFrameDropBelowPage more, and the rest above it.
//
// Frames of an odd width or without sides were not measured, nor X11 at
// scales other than 1 and 2, and are refused.
//
// Under Plasma, Chrome draws its own frame, whose shadow and resize border
// give 16 DIPs at each side and 32 below (GetRestoredFrameBorderInsetsLinux).
// That split was not measured, and the one above is presented there too.
//
// A maximized window fills the work area, and Chrome draws no frame around it:
// the page is the window less the toolbars, as Chrome under GNOME on Wayland at
// scales of 1 and 1.25, and under Xorg and Cinnamon at 1, showed. Under X11 the
// work area is the display's, which pages read, and the window is at its
// corner; under Wayland it is the compositor's, which Wayland tells Chrome
// neither of, so the window is at 0,0 with the size the Persona's desktop
// holds. Under X11 it is refused at other scales, which were not measured;
// under Wayland other scales are laid out by the same rule, as a restored
// window's are, which is assumed, not measured. Its desktop's frame is checked
// as a restored window's is: it is the theme's, which the Persona holds
// whatever its window, and a frame Chrome was not measured with is not
// presented.
//
// Fullscreen was not measured on Linux. The window is the screen, as a
// compositor sizes a fullscreen window under Wayland and a window manager
// under X11, and the page is the window, as Chrome hides its frame and
// toolbars there on every system, which Windows Sessions measured.
base::expected<SessionWindowGeometry, std::string_view> LinuxSessionWindow(
    const Persona& persona) {
  if (std::visit([](const auto& window) { return window.bookmarks_bar; },
                 persona.window)) {
    return base::unexpected(
        "window/bookmarksBar: Chrome's bookmarks bar on Linux is not "
        "measured");
  }
  // ValidateOperatingSystem has made sure a Linux Persona holds its desktop.
  CHECK(persona.linux_desktop);
  const PersonaLinuxDesktop& desktop = *persona.linux_desktop;
  const PersonaDisplay& display = persona.display;
  const bool wayland = desktop.display_server == "wayland";
  const auto& work_area = desktop.wayland_work_area;
  const bool maximized =
      std::holds_alternative<PersonaWindowMaximized>(persona.window);
  if (!wayland && maximized && display.device_pixel_ratio != 1) {
    return base::unexpected(
        "display/devicePixelRatio: Chrome's maximized window under X11 is "
        "measured at a scale of 1 only");
  }
  if (!wayland && display.device_pixel_ratio != 1 &&
      display.device_pixel_ratio != 2) {
    return base::unexpected(
        "display/devicePixelRatio: Chrome's window under X11 is measured at "
        "scales 1 and 2 only");
  }
  const PersonaLinuxDesktopFrame& frame = desktop.frame;
  const int frame_width = static_cast<int>(frame.width);
  if (frame_width == 0 || frame_width % 2 != 0) {
    return base::unexpected(
        "linuxDesktop/frame: Chrome's frame on Linux is measured with sides "
        "of equal, nonzero width only");
  }
  const int side = frame_width / 2;
  const int below = side + kLinuxFrameDropBelowPage;
  if (static_cast<int>(frame.height) < below) {
    return base::unexpected(
        "linuxDesktop/frame: is shorter than Chrome's frame below the page");
  }
  const gfx::Rect screen = ToRect(0, 0, display.width, display.height);
  const WindowGeometry fullscreen = {.bounds = screen, .page = screen};

  if (maximized) {
    if (wayland && !work_area) {
      return base::unexpected(
          "linuxDesktop/waylandWorkArea: a maximized window under Wayland "
          "fills the compositor's work area, which the Persona must hold");
    }
    const gfx::Rect bounds =
        wayland ? ToRect(0, 0, work_area->width, work_area->height)
                : ToRect(display.available_left, display.available_top,
                         display.available_width, display.available_height);
    gfx::Rect page = bounds;
    page.Inset(gfx::Insets::TLBR(kToolbarsHeight, 0, 0, 0));
    if (page.IsEmpty()) {
      return base::unexpected(
          "window: leaves no room for the page below Chrome's toolbars");
    }
    return SessionWindowGeometry{
        .windowed = {.bounds = bounds, .page = page},
        .fullscreen = fullscreen,
    };
  }

  const auto& normal = std::get<PersonaWindowNormal>(persona.window);
  const gfx::Rect bounds =
      ToRect(wayland ? 0 : normal.x, wayland ? 0 : normal.y, normal.width,
             normal.height);
  const gfx::Rect page(bounds.x() + side,
                       bounds.y() + static_cast<int>(frame.height) - below,
                       bounds.width() - frame_width,
                       bounds.height() - static_cast<int>(frame.height));
  if (page.IsEmpty()) {
    return base::unexpected(
        "window: leaves no room for the page inside Chrome's frame");
  }
  return SessionWindowGeometry{
      .windowed = {.bounds = bounds, .page = page},
      .fullscreen = fullscreen,
  };
}

}  // namespace

base::expected<SessionWindowGeometry, std::string_view> ComputeSessionWindow(
    const Persona& persona) {
  if (persona.operating_system.name == "linux") {
    return LinuxSessionWindow(persona);
  }
  const PersonaDisplay& display = persona.display;
  const float scale = static_cast<float>(display.device_pixel_ratio);

  // Of the systems laid out here, Chrome subtracts a frame only on Windows,
  // where it is invisible. A maximized window also needs the frame of the
  // scale Windows was signed in at, which Chrome takes off its bounds, in
  // fullscreen too.
  const bool windows = persona.operating_system.name == "windows";
  const bool maximized =
      std::holds_alternative<PersonaWindowMaximized>(persona.window);
  const std::optional<int> frame =
      windows ? WindowsFrame(display.device_pixel_ratio) : 0;
  const std::optional<int> system_frame =
      windows ? WindowsFrame(
                    display.system_scale.value_or(display.device_pixel_ratio))
              : 0;
  if (!frame) {
    return base::unexpected(
        "display/devicePixelRatio: Chrome's window frame on Windows is "
        "measured at 100%, 125% and 150% only");
  }
  if (maximized && !system_frame) {
    return base::unexpected(
        "display/systemScale: Chrome's window frame on Windows is measured "
        "at 100%, 125% and 150% only");
  }

  // Windows encloses the screen's and work area's device pixels to give pages
  // their CSS pixels, which loses which device pixels they were. Take the
  // largest device-pixel rectangles the CSS ones enclose, which read back
  // unchanged: a 2560-pixel panel at 150% is 1707 CSS pixels, enclosing
  // 2560.5 device pixels.
  const gfx::Rect screen = ToRect(0, 0, display.width, display.height);
  const gfx::Rect work_area =
      ToRect(display.available_left, display.available_top,
             display.available_width, display.available_height);
  const gfx::Rect screen_pixels = gfx::ScaleToEnclosedRect(screen, scale);
  const gfx::Rect work_area_pixels = gfx::ScaleToEnclosedRect(work_area, scale);
  if (gfx::ScaleToEnclosingRect(screen_pixels, 1.0f / scale) != screen ||
      gfx::ScaleToEnclosingRect(work_area_pixels, 1.0f / scale) != work_area) {
    return base::unexpected(
        "display: the screen and work area do not read back from the device "
        "pixels they enclose at devicePixelRatio");
  }

  gfx::Rect bounds_pixels;
  gfx::Rect client_pixels;
  bool bookmarks_bar;
  if (maximized) {
    // Windows outdents a maximized window from the work area by the display's
    // frame. Chrome reports it inset by the frame of the scale Windows was
    // signed in at, and its client area covers the work area.
    bounds_pixels = work_area_pixels;
    bounds_pixels.Inset(*system_frame - *frame);
    client_pixels = work_area_pixels;
    bookmarks_bar =
        std::get<PersonaWindowMaximized>(persona.window).bookmarks_bar;
  } else {
    const auto& normal = std::get<PersonaWindowNormal>(persona.window);
    bounds_pixels = ToRect(normal.x, normal.y, normal.width, normal.height);
    // A restored window's client area leaves out the frame at its sides and
    // bottom; the tab strip takes the top.
    client_pixels = bounds_pixels;
    client_pixels.Inset(gfx::Insets::TLBR(0, *frame, *frame, *frame));
    bookmarks_bar = normal.bookmarks_bar;
  }

  const gfx::Rect page =
      PageInDips(client_pixels, scale,
                 kToolbarsHeight + (bookmarks_bar ? kBookmarksBarHeight : 0));
  if (client_pixels.IsEmpty() || page.IsEmpty()) {
    return base::unexpected(
        "window: leaves no room for the page below Chrome's toolbars");
  }

  // Fullscreen covers the screen with the page alone. Chrome still insets a
  // window entered from maximized, which Windows keeps zoomed, by the frame.
  gfx::Rect fullscreen_pixels = screen_pixels;
  if (maximized) {
    fullscreen_pixels.Inset(*system_frame);
  }
  return SessionWindowGeometry{
      .windowed = {.bounds = ToDips(bounds_pixels, scale), .page = page},
      .fullscreen = {.bounds = ToDips(fullscreen_pixels, scale),
                     .page = PageInDips(screen_pixels, scale, 0)},
  };
}

}  // namespace xrio

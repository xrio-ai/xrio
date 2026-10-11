// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_WINDOW_H_
#define XRIO_BROWSER_SESSION_WINDOW_H_

#include "content/common/content_export.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"

namespace content {
class RenderWidgetHostImpl;
class WebContentsImpl;
}  // namespace content

// These present each Session tab's window as its Persona places it: the size
// its page lays out at and the window rectangle its pages read. The browser's
// own window keeps the host's size, and other contexts keep native values.
namespace xrio {

// Replaces the size the browser's layout gives a tab's main frame. Explicit
// sizes, such as DevTools device emulation, do not pass through here.
CONTENT_EXPORT gfx::Size GetSessionPageSize(
    content::WebContentsImpl& web_contents,
    gfx::Size native_value);

// The window rectangle for a main frame's widget; cross-site frames and a new
// window's first reply read it from there.
CONTENT_EXPORT gfx::Rect GetSessionWindowBounds(
    content::RenderWidgetHostImpl* widget,
    gfx::Rect native_value);

// Where a main frame's widget is on the screen, at its native size, which
// explicit sizes such as DevTools device emulation set. Input events' screen
// positions and cross-site frames' rectangles start from it.
CONTENT_EXPORT gfx::Rect GetSessionPageBounds(
    content::RenderWidgetHostImpl* widget,
    gfx::Rect native_value);

// Whether a hidden widget still receives its window rectangle: a Session
// tab's main frame, whose rectangle does not come from its view. Chrome shows
// a navigation's new widget only once the navigation commits, which the page's
// first script can run before.
CONTENT_EXPORT bool SendsSessionBoundsWhileHidden(
    content::RenderWidgetHostImpl* widget);

// Called when a page enters or leaves fullscreen, before Chrome's native
// transition. Presents the new state at once, so the transition's resizes, in
// whatever order they arrive, keep it.
CONTENT_EXPORT void SetSessionFullscreen(content::WebContentsImpl& web_contents,
                                         bool fullscreen);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_WINDOW_H_

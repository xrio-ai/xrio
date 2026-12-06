// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_window.h"

#include <memory>

#include "base/supports_user_data.h"
#include "content/browser/renderer_host/render_widget_host_impl.h"
#include "content/browser/web_contents/web_contents_impl.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/window_geometry.h"

namespace xrio {
namespace {

// Marks a tab whose page is in fullscreen. Chrome clears its own fullscreen
// state only once the native window reports leaving it, after the resizes
// that leaving it causes.
constexpr char kFullscreenKey[] = "xrio::SessionFullscreen";

class Fullscreen final : public base::SupportsUserData::Data {};

// A Session's window, or null for other contexts, for a Session without a
// Persona, whose window is the machine's, and for contents inside another,
// which their embedder sizes.
const SessionWindowGeometry* GetSessionWindow(
    content::WebContentsImpl& web_contents) {
  if (web_contents.GetOuterWebContents()) {
    return nullptr;
  }
  const auto* presented =
      SessionSettings::GetPresentedPersona(*web_contents.GetBrowserContext());
  return presented ? &presented->window : nullptr;
}

// The window a Session's tab presents now.
const WindowGeometry* GetCurrentWindow(content::WebContentsImpl& web_contents) {
  const auto* window = GetSessionWindow(web_contents);
  if (!window) {
    return nullptr;
  }
  return web_contents.GetUserData(kFullscreenKey) ? &window->fullscreen
                                                  : &window->windowed;
}

// The window a Session tab's main frame widget presents now. Only a page's
// main frame has an owner; widgets such as a select's popup keep their own.
// Return for contexts that present no Persona before casting the delegate to
// WebContentsImpl: in production it always is one, but upstream tests give
// widgets test doubles.
const WindowGeometry* GetWidgetWindow(content::RenderWidgetHostImpl* widget) {
  if (!widget || !widget->owner_delegate() ||
      !SessionSettings::GetPresentedPersona(
          *widget->GetProcess()->GetBrowserContext())) {
    return nullptr;
  }
  auto* web_contents =
      content::WebContentsImpl::FromRenderWidgetHostImpl(widget);
  return web_contents ? GetCurrentWindow(*web_contents) : nullptr;
}

}  // namespace

gfx::Size GetSessionPageSize(content::WebContentsImpl& web_contents,
                             gfx::Size native_value) {
  const auto* window = GetCurrentWindow(web_contents);
  return window ? window->page.size() : native_value;
}

gfx::Rect GetSessionWindowBounds(content::RenderWidgetHostImpl* widget,
                                 gfx::Rect native_value) {
  const auto* window = GetWidgetWindow(widget);
  return window ? window->bounds : native_value;
}

gfx::Rect GetSessionPageBounds(content::RenderWidgetHostImpl* widget,
                               gfx::Rect native_value) {
  const auto* window = GetWidgetWindow(widget);
  return window ? gfx::Rect(window->page.origin(), native_value.size())
                : native_value;
}

bool SendsSessionBoundsWhileHidden(content::RenderWidgetHostImpl* widget) {
  return GetWidgetWindow(widget) != nullptr;
}

void SetSessionFullscreen(content::WebContentsImpl& web_contents,
                          bool fullscreen) {
  if (!GetSessionWindow(web_contents)) {
    return;
  }
  if (fullscreen) {
    web_contents.SetUserData(kFullscreenKey, std::make_unique<Fullscreen>());
  } else {
    web_contents.RemoveUserData(kFullscreenKey);
  }
  if (auto* view = web_contents.GetRenderWidgetHostView()) {
    view->SetSize(
        GetSessionPageSize(web_contents, view->GetViewBounds().size()));
  }
  web_contents.SendScreenRects();
}

}  // namespace xrio

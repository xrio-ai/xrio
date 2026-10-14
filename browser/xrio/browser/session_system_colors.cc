// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_system_colors.h"

#include "third_party/skia/include/core/SkColor.h"
#include "ui/color/color_id.mojom.h"

namespace xrio {
namespace {

// What GetSysColor returns for each of its COLOR_ indices that Chrome on
// Windows reads, named after them, with Windows' default colors. A
// high-contrast theme replaces them, and a Session never presents one.
constexpr SkColor kBtnFace = SkColorSetRGB(240, 240, 240);
constexpr SkColor kBtnText = SK_ColorBLACK;
constexpr SkColor kGrayText = SkColorSetRGB(109, 109, 109);
constexpr SkColor kHighlight = SkColorSetRGB(0, 120, 215);
constexpr SkColor kHighlightText = SK_ColorWHITE;
constexpr SkColor kHotlight = SkColorSetRGB(0, 102, 204);
constexpr SkColor kMenuHilight = SkColorSetRGB(0, 120, 215);
constexpr SkColor kScrollbar = SkColorSetRGB(200, 200, 200);
constexpr SkColor kWindow = SK_ColorWHITE;
constexpr SkColor kWindowText = SK_ColorBLACK;

}  // namespace

void ApplyWindowsSystemColors(ui::RendererColorMap& light_colors) {
  using color::mojom::RendererColorId;
  // Chrome on Windows maps Windows' colors to the CSS system colors this way
  // for a light scheme (MapNativeColorsToCssSystemColors in
  // ui/color/win/css_system_color_mixer_win.cc).
  light_colors[RendererColorId::kColorCssSystemBtnFace] = kBtnFace;
  light_colors[RendererColorId::kColorCssSystemBtnText] = kBtnText;
  light_colors[RendererColorId::kColorCssSystemGrayText] = kGrayText;
  light_colors[RendererColorId::kColorCssSystemHighlight] = kHighlight;
  light_colors[RendererColorId::kColorCssSystemHighlightText] = kHighlightText;
  light_colors[RendererColorId::kColorCssSystemHotlight] = kHotlight;
  light_colors[RendererColorId::kColorCssSystemMenuHilight] = kMenuHilight;
  light_colors[RendererColorId::kColorCssSystemScrollbar] = kScrollbar;
  light_colors[RendererColorId::kColorCssSystemWindow] = kWindow;
  light_colors[RendererColorId::kColorCssSystemWindowText] = kWindowText;
  light_colors[RendererColorId::kColorCssSystemField] = kWindow;
  light_colors[RendererColorId::kColorCssSystemFieldText] = kWindowText;
  light_colors[RendererColorId::kColorCssSystemActiveText] = kHotlight;
  light_colors[RendererColorId::kColorCssSystemLinkText] = kHotlight;
  light_colors[RendererColorId::kColorCssSystemVisitedText] = kHotlight;
}

}  // namespace xrio

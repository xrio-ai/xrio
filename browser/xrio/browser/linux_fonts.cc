// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/linux_fonts.h"

#include <algorithm>
#include <array>
#include <string_view>

#include "base/check.h"
#include "base/command_line.h"
#include "ui/gfx/switches.h"

namespace xrio {
namespace {

constexpr LinuxFontDefault kLinuxFontDefaults[] = {
    {GenericFamily::kStandard, "Zyyy", "Times New Roman"},
    {GenericFamily::kFixed, "Zyyy", "Monospace"},
    {GenericFamily::kSerif, "Zyyy", "Times New Roman"},
    {GenericFamily::kSansSerif, "Zyyy", "Arial"},
    {GenericFamily::kCursive, "Zyyy", "Comic Sans MS"},
    {GenericFamily::kFantasy, "Zyyy", "Impact"},
    {GenericFamily::kMath, "Zyyy", "Latin Modern Math"},
    {GenericFamily::kFixed, "Jpan", "Noto Sans Mono CJK JP"},
    {GenericFamily::kStandard, "Jpan",
     ",Noto Sans JP,Noto Sans CJK JP,Times New Roman"},
    {GenericFamily::kSerif, "Jpan",
     ",Noto Serif JP,Noto Serif CJK JP,Times New Roman"},
    {GenericFamily::kSansSerif, "Jpan", ",Noto Sans JP,Noto Sans CJK JP,Arial"},
    {GenericFamily::kStandard, "Hang",
     ",Noto Sans KR,Noto Sans CJK KR,Times New Roman"},
    {GenericFamily::kSerif, "Hang",
     ",Noto Serif KR,Noto Serif CJK KR,Times New Roman"},
    {GenericFamily::kSansSerif, "Hang", ",Noto Sans KR,Noto Sans CJK KR,Arial"},
    {GenericFamily::kStandard, "Hans",
     ",Noto Sans SC,Noto Sans CJK SC,Times New Roman"},
    {GenericFamily::kSerif, "Hans",
     ",Noto Serif SC,Noto Serif CJK SC,Times New Roman"},
    {GenericFamily::kSansSerif, "Hans", ",Noto Sans SC,Noto Sans CJK SC,Arial"},
    {GenericFamily::kStandard, "Hant",
     ",Noto Sans TC,Noto Sans CJK TC,Times New Roman"},
    {GenericFamily::kSerif, "Hant",
     ",Noto Serif TC,Noto Serif CJK TC,Times New Roman"},
    {GenericFamily::kSansSerif, "Hant", ",Noto Sans TC,Noto Sans CJK TC,Arial"},
    {GenericFamily::kStandard, "Deva", "Noto Sans Devanagari"},
    {GenericFamily::kFixed, "Deva", "Noto Sans Mono"},
    {GenericFamily::kSerif, "Deva", "Noto Serif Devanagari"},
    {GenericFamily::kSansSerif, "Deva", "Noto Sans Devanagari"},
};

// Of the lists' families, those Ubuntu 26.04's fonts have: Noto CJK, but no
// Noto Sans JP, KR, SC or TC of their own; Times New Roman and Arial are
// Liberation's metric-compatible stand-ins.
constexpr auto kUbuntu2604Defaults = std::to_array<std::string_view>({
    "Arial",
    "Noto Sans CJK JP",
    "Noto Sans CJK KR",
    "Noto Sans CJK SC",
    "Noto Sans CJK TC",
    "Noto Serif CJK JP",
    "Noto Serif CJK KR",
    "Noto Serif CJK SC",
    "Noto Serif CJK TC",
    "Times New Roman",
});

}  // namespace

bool IsPresentedLinuxFontSet(std::string_view font_set) {
  return font_set == "ubuntu-26.04";
}

gfx::FontRenderParams LinuxDesktopTextSettings(std::string_view font_set) {
  CHECK(IsPresentedLinuxFontSet(font_set));
  // GNOME's interface settings as Ubuntu installs them: font-antialiasing
  // 'rgba', font-rgba-order 'rgb' and font-hinting 'slight', which GTK gives
  // Chrome.
  gfx::FontRenderParams settings;
  settings.antialiasing = true;
  settings.subpixel_rendering = gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB;
  settings.hinting = gfx::FontRenderParams::HINTING_SLIGHT;
  return settings;
}

gfx::FontRenderParams LinuxRendererTextSettings(std::string_view font_set,
                                                float device_scale_factor) {
  gfx::FontRenderParams settings = LinuxDesktopTextSettings(font_set);
  // fontconfig leaves fonts' embedded bitmaps on, as the set's rules do.
  settings.use_bitmaps = true;
  FinishLinuxRenderParams(settings, device_scale_factor);
  return settings;
}

void FinishLinuxRenderParams(gfx::FontRenderParams& params,
                             float device_scale_factor) {
  if (!params.antialiasing) {
    params.hinting = gfx::FontRenderParams::HINTING_FULL;
    params.subpixel_rendering = gfx::FontRenderParams::SUBPIXEL_RENDERING_NONE;
    params.subpixel_positioning = false;
  } else if (!base::CommandLine::ForCurrentProcess()->HasSwitch(
                 switches::kDisableFontSubpixelPositioning)) {
    params.subpixel_positioning = device_scale_factor > 1.0f;
    if (params.subpixel_positioning) {
      params.hinting = gfx::FontRenderParams::HINTING_NONE;
    }
  }
}

base::span<const LinuxFontDefault> LinuxFontDefaults() {
  return kLinuxFontDefaults;
}

bool LinuxFontSetHasDefault(std::string_view font_set,
                            std::string_view family) {
  return font_set == "ubuntu-26.04" &&
         std::ranges::contains(kUbuntu2604Defaults, family);
}

}  // namespace xrio

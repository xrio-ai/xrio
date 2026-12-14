// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/linux_fonts.h"

#include <algorithm>
#include <array>
#include <iterator>
#include <string_view>
#include <vector>

#include "base/check.h"
#include "base/command_line.h"
#include "base/notreached.h"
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
    {GenericFamily::kStandard, "Aran", "Noto Nastaliq Urdu"},
    {GenericFamily::kSerif, "Aran", "Noto Nastaliq Urdu"},
    {GenericFamily::kSansSerif, "Aran", "Noto Nastaliq Urdu"},
};

// Of the default lists' families, those a set with Noto CJK has, as
// Ubuntu's and Mint's do, though no Noto Sans JP, KR, SC or TC of its own;
// Times New Roman and Arial are Liberation's metric-compatible stand-ins.
constexpr auto kNotoCjkDefaults = std::to_array<std::string_view>({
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

// Of the default lists' families, those a set without CJK fonts has, as
// Debian's does: Liberation's stand-ins alone.
constexpr auto kLiberationDefaults = std::to_array<std::string_view>({
    "Arial",
    "Times New Roman",
});

// Which of the default lists' families a set has.
enum class SetDefaults { kLiberation, kNotoCjk };

// A font set the browser bundles (browser/fonts/<set>.packages), whose
// fonts Chrome measured on its distribution's desktop: Ubuntu 26.04's on a
// laptop, the others on the desktop run headless in a container of its
// default installation. Installs from Ubuntu 24.04's, Mint's and Debian's
// images have the same fonts and fontconfig rules, but for Mint's
// language-selector-common, which its installer removes, and Debian's Symbola,
// which the set leaves out; Mint's script samples were measured again without
// language-selector-common. With how that desktop draws text, by its default
// settings,
// which GTK gives Chrome: GNOME's as Ubuntu installs them,
// font-antialiasing 'rgba' and font-rgba-order 'rgb'; Cinnamon's on Mint,
// the same; and GNOME's own on Debian, 'grayscale'. All hint 'slight'.
struct PresentedSet {
  std::string_view name;
  gfx::FontRenderParams::SubpixelRendering subpixel_rendering;
  SetDefaults defaults;
};

constexpr PresentedSet kPresentedSets[] = {
    {"debian-13-gnome", gfx::FontRenderParams::SUBPIXEL_RENDERING_NONE,
     SetDefaults::kLiberation},
    {"mint-22.3", gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB,
     SetDefaults::kNotoCjk},
    {"ubuntu-24.04", gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB,
     SetDefaults::kNotoCjk},
    {"ubuntu-26.04", gfx::FontRenderParams::SUBPIXEL_RENDERING_RGB,
     SetDefaults::kNotoCjk},
};

const PresentedSet* FindPresentedSet(std::string_view font_set) {
  const auto* set =
      std::ranges::find(kPresentedSets, font_set, &PresentedSet::name);
  return set == std::end(kPresentedSets) ? nullptr : set;
}

}  // namespace

bool IsPresentedLinuxFontSet(std::string_view font_set) {
  return FindPresentedSet(font_set) != nullptr;
}

std::vector<std::string_view> PresentedLinuxFontSets() {
  std::vector<std::string_view> names;
  for (const PresentedSet& set : kPresentedSets) {
    names.push_back(set.name);
  }
  return names;
}

gfx::FontRenderParams LinuxDesktopTextSettings(std::string_view font_set) {
  const PresentedSet* set = FindPresentedSet(font_set);
  CHECK(set);
  gfx::FontRenderParams settings;
  settings.antialiasing = true;
  settings.subpixel_rendering = set->subpixel_rendering;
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
  const PresentedSet* set = FindPresentedSet(font_set);
  if (!set) {
    return false;
  }
  switch (set->defaults) {
    case SetDefaults::kLiberation:
      return std::ranges::contains(kLiberationDefaults, family);
    case SetDefaults::kNotoCjk:
      return std::ranges::contains(kNotoCjkDefaults, family);
  }
  NOTREACHED();
}

}  // namespace xrio

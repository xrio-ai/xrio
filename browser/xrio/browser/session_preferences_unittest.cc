// SPDX-License-Identifier: AGPL-3.0-only
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "ui/display/screen_infos.h"
#include "xrio/browser/session_settings.h"

namespace content {
namespace {

using blink::mojom::HoverType;
using blink::mojom::PointerType;
using blink::mojom::PreferredColorScheme;
using blink::web_pref::WebPreferences;

std::unique_ptr<TestBrowserContext> CreateSession(
    xrio::PersonaInput input,
    xrio::PersonaPreferences preferences,
    std::string operating_system = "windows") {
  xrio::Persona persona;
  persona.input = std::move(input);
  persona.preferences = std::move(preferences);
  persona.operating_system.name = std::move(operating_system);
  persona.display.width = 1920;
  persona.display.height = 1080;
  persona.display.available_width = 1920;
  persona.display.available_height = 1040;
  persona.display.color_depth = 24;
  persona.display.pixel_depth = 24;
  persona.display.device_pixel_ratio = 1;
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    std::move(persona), xrio::SessionWindowGeometry(),
                    std::nullopt, std::nullopt));
  return context;
}

class SessionPreferencesTest : public testing::Test {
 private:
  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionPreferencesTest, SessionsReplaceEveryHostValue) {
  const auto desktop =
      CreateSession({.max_touch_points = 0, .pointer = "fine", .hover = true},
                    {.color_scheme = "light",
                     .reduced_motion = false,
                     .reduced_transparency = false});
  const auto touch = CreateSession(
      {.max_touch_points = 5, .pointer = "coarse", .hover = false},
      {.color_scheme = "dark",
       .reduced_motion = true,
       .reduced_transparency = true});

  for (const bool host_reduces : {false, true}) {
    WebPreferences host;
    host.prefers_reduced_motion = host_reduces;
    host.prefers_reduced_transparency = host_reduces;
    host.pointer_events_max_touch_points = 10;
    host.primary_pointer_type = PointerType::kPointerNone;
    host.available_pointer_types = 0;
    host.primary_hover_type = HoverType::kHoverNone;
    host.available_hover_types = 0;

    auto preferences = host;
    xrio::SessionSettings::ApplyWebPreferences(*desktop, preferences);
    EXPECT_EQ(preferences.pointer_events_max_touch_points, 0);
    EXPECT_EQ(preferences.primary_pointer_type, PointerType::kPointerFineType);
    EXPECT_EQ(preferences.available_pointer_types,
              static_cast<int>(PointerType::kPointerFineType));
    EXPECT_EQ(preferences.primary_hover_type, HoverType::kHoverHoverType);
    EXPECT_EQ(preferences.available_hover_types,
              static_cast<int>(HoverType::kHoverHoverType));
    EXPECT_FALSE(preferences.prefers_reduced_motion);
    EXPECT_FALSE(preferences.prefers_reduced_transparency);

    preferences = host;
    xrio::SessionSettings::ApplyWebPreferences(*touch, preferences);
    EXPECT_EQ(preferences.pointer_events_max_touch_points, 5);
    EXPECT_EQ(preferences.primary_pointer_type,
              PointerType::kPointerCoarseType);
    EXPECT_EQ(preferences.available_pointer_types,
              static_cast<int>(PointerType::kPointerCoarseType));
    EXPECT_EQ(preferences.primary_hover_type, HoverType::kHoverNone);
    EXPECT_EQ(preferences.available_hover_types,
              static_cast<int>(HoverType::kHoverNone));
    EXPECT_TRUE(preferences.prefers_reduced_motion);
    EXPECT_TRUE(preferences.prefers_reduced_transparency);
  }

  for (const auto host :
       {PreferredColorScheme::kLight, PreferredColorScheme::kDark}) {
    EXPECT_EQ(xrio::SessionSettings::GetColorScheme(*desktop, host),
              PreferredColorScheme::kLight);
    EXPECT_EQ(xrio::SessionSettings::GetColorScheme(*touch, host),
              PreferredColorScheme::kDark);
  }
}

TEST_F(SessionPreferencesTest, TouchPointsDoNotChooseThePrimaryPointer) {
  const auto convertible = CreateSession(
      {.max_touch_points = 10, .pointer = "fine", .hover = true}, {});
  WebPreferences preferences;
  xrio::SessionSettings::ApplyWebPreferences(*convertible, preferences);
  EXPECT_EQ(preferences.pointer_events_max_touch_points, 10);
  EXPECT_EQ(preferences.primary_pointer_type, PointerType::kPointerFineType);
  EXPECT_EQ(preferences.available_pointer_types,
            static_cast<int>(PointerType::kPointerFineType) |
                static_cast<int>(PointerType::kPointerCoarseType));
  EXPECT_EQ(preferences.primary_hover_type, HoverType::kHoverHoverType);
  EXPECT_EQ(preferences.available_hover_types,
            static_cast<int>(HoverType::kHoverHoverType));

  const auto secondary_touch = CreateSession(
      {.max_touch_points = 5, .pointer = "none", .hover = false}, {});
  xrio::SessionSettings::ApplyWebPreferences(*secondary_touch, preferences);
  EXPECT_EQ(preferences.primary_pointer_type, PointerType::kPointerNone);
  EXPECT_EQ(preferences.available_pointer_types,
            static_cast<int>(PointerType::kPointerCoarseType));

  const auto none = CreateSession(
      {.max_touch_points = 0, .pointer = "none", .hover = false}, {});
  xrio::SessionSettings::ApplyWebPreferences(*none, preferences);
  EXPECT_EQ(preferences.pointer_events_max_touch_points, 0);
  EXPECT_EQ(preferences.primary_pointer_type, PointerType::kPointerNone);
  EXPECT_EQ(preferences.available_pointer_types,
            static_cast<int>(PointerType::kPointerNone));
  EXPECT_EQ(preferences.primary_hover_type, HoverType::kHoverNone);
  EXPECT_EQ(preferences.available_hover_types,
            static_cast<int>(HoverType::kHoverNone));
}

TEST_F(SessionPreferencesTest, OrdinaryContextsKeepEveryHostPreference) {
  TestBrowserContext ordinary;
  WebPreferences host;
  host.pointer_events_max_touch_points = 3;
  host.prefers_reduced_motion = true;
  host.prefers_reduced_transparency = true;
  auto preferences = host;
  xrio::SessionSettings::ApplyWebPreferences(ordinary, preferences);
  EXPECT_EQ(preferences.pointer_events_max_touch_points, 3);
  EXPECT_EQ(preferences.primary_pointer_type, host.primary_pointer_type);
  EXPECT_EQ(preferences.available_pointer_types, host.available_pointer_types);
  EXPECT_EQ(preferences.primary_hover_type, host.primary_hover_type);
  EXPECT_EQ(preferences.available_hover_types, host.available_hover_types);
  EXPECT_TRUE(preferences.prefers_reduced_motion);
  EXPECT_TRUE(preferences.prefers_reduced_transparency);
  for (const auto scheme :
       {PreferredColorScheme::kLight, PreferredColorScheme::kDark}) {
    EXPECT_EQ(xrio::SessionSettings::GetColorScheme(ordinary, scheme), scheme);
  }
}

TEST_F(SessionPreferencesTest, ScreenSnapshotsUseThePlatformsCursorSize) {
  display::ScreenInfos host{display::ScreenInfo()};
  host.system_cursor_size = gfx::Size(64, 64);
  const auto windows = CreateSession({}, {}, "windows");
  const auto mac = CreateSession({}, {}, "macos");
  const auto linux = CreateSession({}, {}, "linux");
  EXPECT_EQ(
      xrio::SessionSettings::GetScreenInfos(*windows, host).system_cursor_size,
      gfx::Size(32, 32));
  EXPECT_EQ(
      xrio::SessionSettings::GetScreenInfos(*mac, host).system_cursor_size,
      gfx::Size());
  EXPECT_EQ(
      xrio::SessionSettings::GetScreenInfos(*linux, host).system_cursor_size,
      gfx::Size());
  host.system_cursor_size = gfx::Size(96, 96);
  EXPECT_EQ(
      xrio::SessionSettings::GetScreenInfos(*windows, host).system_cursor_size,
      gfx::Size(32, 32));
  TestBrowserContext ordinary;
  EXPECT_EQ(
      xrio::SessionSettings::GetScreenInfos(ordinary, host).system_cursor_size,
      host.system_cursor_size);
}

}  // namespace
}  // namespace content

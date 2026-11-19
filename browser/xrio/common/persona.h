// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#ifndef XRIO_COMMON_PERSONA_H_
#define XRIO_COMMON_PERSONA_H_
#include <optional>
#include <string>
#include <string_view>
#include <variant>
#include <vector>
#include "base/types/expected.h"
#include "base/values.h"
namespace xrio {
// Decoding retains the failing location without copying untrusted values.
struct PersonaValidationError { std::string path; std::string reason; };
struct PersonaOperatingSystem {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

struct PersonaHardware {
  double concurrency{};
  std::variant<double, std::monostate> device_memory{};
  std::optional<std::variant<double, std::monostate>> cpu_performance{};
  std::optional<double> physical_memory{};
};

struct PersonaDisplay {
  double width{};
  double height{};
  double available_width{};
  double available_height{};
  double available_left{};
  double available_top{};
  double color_depth{};
  double pixel_depth{};
  double device_pixel_ratio{};
  std::optional<double> text_scale{};
  std::optional<double> system_scale{};
  std::string color_gamut{};
  bool high_dynamic_range{};
  std::optional<std::string> label{};
  std::optional<bool> is_internal{};
};

struct PersonaInput {
  double max_touch_points{};
  std::string pointer{};
  bool hover{};
};

struct PersonaWindowMaximized {
  std::string state{};
  bool bookmarks_bar{};
};

struct PersonaWindowNormal {
  std::string state{};
  bool bookmarks_bar{};
  double x{};
  double y{};
  double width{};
  double height{};
};

using PersonaWindow = std::variant<PersonaWindowMaximized, PersonaWindowNormal>;

struct PersonaPreferences {
  std::string color_scheme{};
  bool reduced_motion{};
  bool reduced_transparency{};
};

struct PersonaFonts {
  std::vector<std::string> packs{};
  std::vector<std::string> extra_families{};
};

struct PersonaGraphicsGpu {
  double vendor_id{};
  double device_id{};
  std::string description{};
};

struct PersonaGraphicsWebgl {
  double max_samples{};
};

struct PersonaGraphicsWebgpu {
  double subgroup_min_size{};
  double subgroup_max_size{};
  std::vector<std::string> optional_features{};
};

struct PersonaGraphics {
  PersonaGraphicsGpu gpu{};
  PersonaGraphicsWebgl webgl{};
  std::variant<PersonaGraphicsWebgpu, std::monostate> webgpu{};
};

struct PersonaAudioOutputLatencyMs {
  double interactive{};
  double balanced{};
  double playback{};
};

struct PersonaAudio {
  double sample_rate{};
  double max_channel_count{};
  double period_frames{};
  PersonaAudioOutputLatencyMs output_latency_ms{};
};

struct PersonaSpeechVoicesItem {
  std::string name{};
  std::string lang{};
};

struct PersonaSpeech {
  std::vector<PersonaSpeechVoicesItem> voices{};
};

struct PersonaMediaDevices {
  bool audio_input{};
  bool video_input{};
  bool audio_output{};
};

struct PersonaMediaVideoDecodersItem {
  std::string profile{};
  std::string max_resolution{};
  bool portrait{};
};

struct PersonaMediaVideoEncodersItem {
  std::string profile{};
  double max_width{};
  double max_height{};
  double max_framerate{};
};

struct PersonaMedia {
  std::vector<PersonaMediaVideoDecodersItem> video_decoders{};
  std::vector<PersonaMediaVideoEncodersItem> video_encoders{};
};

struct PersonaFieldTrials {
  double unload_bucket{};
  double unload_rollout_percent{};
};

struct PersonaLinuxDesktopFrame {
  double width{};
  double height{};
};

struct PersonaLinuxDesktopWaylandWorkArea {
  double width{};
  double height{};
};

struct PersonaLinuxDesktopSelection {
  std::string background{};
  std::string foreground{};
};

struct PersonaLinuxDesktop {
  std::string display_server{};
  std::string font_set{};
  std::string system_ui_family{};
  PersonaLinuxDesktopFrame frame{};
  std::optional<PersonaLinuxDesktopWaylandWorkArea> wayland_work_area{};
  PersonaLinuxDesktopSelection selection{};
  std::string keyboard_layout{};
};

struct Persona {
  double schema_version{};
  std::string id{};
  std::string browser_version{};
  PersonaOperatingSystem operating_system{};
  PersonaHardware hardware{};
  PersonaDisplay display{};
  PersonaInput input{};
  PersonaWindow window{};
  PersonaPreferences preferences{};
  PersonaFonts fonts{};
  PersonaGraphics graphics{};
  PersonaAudio audio{};
  PersonaSpeech speech{};
  PersonaMediaDevices media_devices{};
  PersonaMedia media{};
  PersonaFieldTrials field_trials{};
  std::optional<PersonaLinuxDesktop> linux_desktop{};
};
// Decode structural data before any resource or Session admission.
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input);
// Encode a decoded value without turning absence into an unavailable measurement.
base::Value EncodePersona(const Persona& value);
// Identifies the exact authoritative definition compiled into these codecs.
std::string_view PersonaSchemaIdentity();
}  // namespace xrio
#endif  // XRIO_COMMON_PERSONA_H_

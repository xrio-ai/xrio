// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#ifndef XRIO_COMMON_PERSONA_H_
#define XRIO_COMMON_PERSONA_H_
#include <optional>
#include <string>
#include <string_view>
#include <variant>
#include "base/types/expected.h"
#include "base/values.h"
namespace xrio {
// Decoding retains the failing location without copying untrusted values.
struct PersonaValidationError { std::string path; std::string reason; };
namespace persona_generated {
struct PersonaObject5 {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

struct PersonaObject11 {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

struct PersonaObject17 {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

struct PersonaObject23 {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

struct PersonaObject31 {
  std::string name{};
  std::string platform_version{};
  std::string architecture{};
  std::string bitness{};
  bool wow64{};
};

using PersonaUnion4 = std::variant<PersonaObject5, PersonaObject11, PersonaObject17, PersonaObject23, PersonaObject31>;

using PersonaUnion41 = std::variant<double, std::monostate>;

using PersonaUnion49 = std::variant<double, std::monostate>;

struct PersonaObject39 {
  double concurrency{};
  PersonaUnion41 device_memory_gi_b{};
  std::optional<PersonaUnion49> cpu_performance{};
};

struct PersonaObject57 {
  double width{};
  double height{};
  double available_width{};
  double available_height{};
  double color_depth{};
  double pixel_depth{};
  double device_pixel_ratio{};
};

struct PersonaObject72 {
  double max_touch_points{};
  std::string pointer{};
  bool hover{};
};

struct PersonaObject76 {
  double max_touch_points{};
  std::string pointer{};
  bool hover{};
};

using PersonaUnion71 = std::variant<PersonaObject72, PersonaObject76>;

struct PersonaObject0 {
  double schema_version{};
  std::string id{};
  std::string browser_version{};
  PersonaUnion4 operating_system{};
  PersonaObject39 hardware{};
  PersonaObject57 display{};
  PersonaUnion71 input{};
};

using Persona = PersonaObject0;
}  // namespace persona_generated
using Persona = persona_generated::Persona;
// Decode structural data before any resource or Session admission.
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input);
// Encode a decoded value without turning absence into an unavailable measurement.
base::Value EncodePersona(const Persona& value);
// Identifies the exact authoritative definition compiled into these codecs.
std::string_view PersonaSchemaIdentity();
}  // namespace xrio
#endif  // XRIO_COMMON_PERSONA_H_

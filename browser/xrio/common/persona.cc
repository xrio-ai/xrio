// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#include "xrio/common/persona.h"
#include <cmath>
#include <cstddef>
#include <limits>
#include <type_traits>
#include <utility>
#include "base/no_destructor.h"
#include "third_party/re2/src/re2/re2.h"
namespace xrio {
namespace {
static_assert(std::numeric_limits<double>::is_iec559 && std::numeric_limits<double>::digits == 53);
re2::RE2::Options PatternOptions() {
  re2::RE2::Options options;
  options.set_log_errors(false);
  options.set_max_mem(16 * 1024 * 1024);
  return options;
}

base::expected<double, PersonaValidationError> Decode1(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 1.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode1(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode2(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[a-z0-9][a-z0-9._-]{0,63}$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 64 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode2(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode3(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[1-9][0-9]{0,3}\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 22 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode3(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode6(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("windows", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode6(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode7(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode7(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode8(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode8(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode9(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode9(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode10(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode10(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject5, PersonaValidationError> Decode5(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject5 value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode6(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_platform_version = object.Find("platformVersion");
  if (field_platform_version == nullptr) return base::unexpected(PersonaValidationError{path + "/platformVersion", "A required property is absent"});
  if (field_platform_version != nullptr) {
    auto decoded = Decode7(*field_platform_version, path + "/platformVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.platform_version = std::move(*decoded);
  }
  const auto* field_architecture = object.Find("architecture");
  if (field_architecture == nullptr) return base::unexpected(PersonaValidationError{path + "/architecture", "A required property is absent"});
  if (field_architecture != nullptr) {
    auto decoded = Decode8(*field_architecture, path + "/architecture");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.architecture = std::move(*decoded);
  }
  const auto* field_bitness = object.Find("bitness");
  if (field_bitness == nullptr) return base::unexpected(PersonaValidationError{path + "/bitness", "A required property is absent"});
  if (field_bitness != nullptr) {
    auto decoded = Decode9(*field_bitness, path + "/bitness");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bitness = std::move(*decoded);
  }
  const auto* field_wow64 = object.Find("wow64");
  if (field_wow64 == nullptr) return base::unexpected(PersonaValidationError{path + "/wow64", "A required property is absent"});
  if (field_wow64 != nullptr) {
    auto decoded = Decode10(*field_wow64, path + "/wow64");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wow64 = std::move(*decoded);
  }
  return value;
}

base::Value Encode5(const persona_generated::PersonaObject5& value) {
  base::DictValue object;
  object.Set("name", Encode6(value.name));
  object.Set("platformVersion", Encode7(value.platform_version));
  object.Set("architecture", Encode8(value.architecture));
  object.Set("bitness", Encode9(value.bitness));
  object.Set("wow64", Encode10(value.wow64));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode12(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("windows", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode12(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode13(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode13(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode14(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode14(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode15(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("32", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode15(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode16(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode16(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject11, PersonaValidationError> Decode11(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject11 value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode12(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_platform_version = object.Find("platformVersion");
  if (field_platform_version == nullptr) return base::unexpected(PersonaValidationError{path + "/platformVersion", "A required property is absent"});
  if (field_platform_version != nullptr) {
    auto decoded = Decode13(*field_platform_version, path + "/platformVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.platform_version = std::move(*decoded);
  }
  const auto* field_architecture = object.Find("architecture");
  if (field_architecture == nullptr) return base::unexpected(PersonaValidationError{path + "/architecture", "A required property is absent"});
  if (field_architecture != nullptr) {
    auto decoded = Decode14(*field_architecture, path + "/architecture");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.architecture = std::move(*decoded);
  }
  const auto* field_bitness = object.Find("bitness");
  if (field_bitness == nullptr) return base::unexpected(PersonaValidationError{path + "/bitness", "A required property is absent"});
  if (field_bitness != nullptr) {
    auto decoded = Decode15(*field_bitness, path + "/bitness");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bitness = std::move(*decoded);
  }
  const auto* field_wow64 = object.Find("wow64");
  if (field_wow64 == nullptr) return base::unexpected(PersonaValidationError{path + "/wow64", "A required property is absent"});
  if (field_wow64 != nullptr) {
    auto decoded = Decode16(*field_wow64, path + "/wow64");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wow64 = std::move(*decoded);
  }
  return value;
}

base::Value Encode11(const persona_generated::PersonaObject11& value) {
  base::DictValue object;
  object.Set("name", Encode12(value.name));
  object.Set("platformVersion", Encode13(value.platform_version));
  object.Set("architecture", Encode14(value.architecture));
  object.Set("bitness", Encode15(value.bitness));
  object.Set("wow64", Encode16(value.wow64));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode18(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("windows", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode18(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode19(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode19(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode20(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arm", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode20(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode21(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode21(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode22(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode22(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject17, PersonaValidationError> Decode17(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject17 value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode18(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_platform_version = object.Find("platformVersion");
  if (field_platform_version == nullptr) return base::unexpected(PersonaValidationError{path + "/platformVersion", "A required property is absent"});
  if (field_platform_version != nullptr) {
    auto decoded = Decode19(*field_platform_version, path + "/platformVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.platform_version = std::move(*decoded);
  }
  const auto* field_architecture = object.Find("architecture");
  if (field_architecture == nullptr) return base::unexpected(PersonaValidationError{path + "/architecture", "A required property is absent"});
  if (field_architecture != nullptr) {
    auto decoded = Decode20(*field_architecture, path + "/architecture");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.architecture = std::move(*decoded);
  }
  const auto* field_bitness = object.Find("bitness");
  if (field_bitness == nullptr) return base::unexpected(PersonaValidationError{path + "/bitness", "A required property is absent"});
  if (field_bitness != nullptr) {
    auto decoded = Decode21(*field_bitness, path + "/bitness");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bitness = std::move(*decoded);
  }
  const auto* field_wow64 = object.Find("wow64");
  if (field_wow64 == nullptr) return base::unexpected(PersonaValidationError{path + "/wow64", "A required property is absent"});
  if (field_wow64 != nullptr) {
    auto decoded = Decode22(*field_wow64, path + "/wow64");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wow64 = std::move(*decoded);
  }
  return value;
}

base::Value Encode17(const persona_generated::PersonaObject17& value) {
  base::DictValue object;
  object.Set("name", Encode18(value.name));
  object.Set("platformVersion", Encode19(value.platform_version));
  object.Set("architecture", Encode20(value.architecture));
  object.Set("bitness", Encode21(value.bitness));
  object.Set("wow64", Encode22(value.wow64));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode24(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("macos", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode24(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode25(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode25(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode27(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode27(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode28(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arm", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode26(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode27(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode28(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode26(const std::string& value) {
  return Encode27(value);
}

base::expected<std::string, PersonaValidationError> Decode29(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode29(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode30(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode30(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject23, PersonaValidationError> Decode23(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject23 value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode24(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_platform_version = object.Find("platformVersion");
  if (field_platform_version == nullptr) return base::unexpected(PersonaValidationError{path + "/platformVersion", "A required property is absent"});
  if (field_platform_version != nullptr) {
    auto decoded = Decode25(*field_platform_version, path + "/platformVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.platform_version = std::move(*decoded);
  }
  const auto* field_architecture = object.Find("architecture");
  if (field_architecture == nullptr) return base::unexpected(PersonaValidationError{path + "/architecture", "A required property is absent"});
  if (field_architecture != nullptr) {
    auto decoded = Decode26(*field_architecture, path + "/architecture");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.architecture = std::move(*decoded);
  }
  const auto* field_bitness = object.Find("bitness");
  if (field_bitness == nullptr) return base::unexpected(PersonaValidationError{path + "/bitness", "A required property is absent"});
  if (field_bitness != nullptr) {
    auto decoded = Decode29(*field_bitness, path + "/bitness");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bitness = std::move(*decoded);
  }
  const auto* field_wow64 = object.Find("wow64");
  if (field_wow64 == nullptr) return base::unexpected(PersonaValidationError{path + "/wow64", "A required property is absent"});
  if (field_wow64 != nullptr) {
    auto decoded = Decode30(*field_wow64, path + "/wow64");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wow64 = std::move(*decoded);
  }
  return value;
}

base::Value Encode23(const persona_generated::PersonaObject23& value) {
  base::DictValue object;
  object.Set("name", Encode24(value.name));
  object.Set("platformVersion", Encode25(value.platform_version));
  object.Set("architecture", Encode26(value.architecture));
  object.Set("bitness", Encode29(value.bitness));
  object.Set("wow64", Encode30(value.wow64));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode32(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("linux", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode32(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode33(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("", 0)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode33(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode35(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode35(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode36(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arm", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode34(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode35(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode36(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode34(const std::string& value) {
  return Encode35(value);
}

base::expected<std::string, PersonaValidationError> Decode37(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode37(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode38(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode38(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject31, PersonaValidationError> Decode31(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject31 value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode32(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_platform_version = object.Find("platformVersion");
  if (field_platform_version == nullptr) return base::unexpected(PersonaValidationError{path + "/platformVersion", "A required property is absent"});
  if (field_platform_version != nullptr) {
    auto decoded = Decode33(*field_platform_version, path + "/platformVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.platform_version = std::move(*decoded);
  }
  const auto* field_architecture = object.Find("architecture");
  if (field_architecture == nullptr) return base::unexpected(PersonaValidationError{path + "/architecture", "A required property is absent"});
  if (field_architecture != nullptr) {
    auto decoded = Decode34(*field_architecture, path + "/architecture");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.architecture = std::move(*decoded);
  }
  const auto* field_bitness = object.Find("bitness");
  if (field_bitness == nullptr) return base::unexpected(PersonaValidationError{path + "/bitness", "A required property is absent"});
  if (field_bitness != nullptr) {
    auto decoded = Decode37(*field_bitness, path + "/bitness");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bitness = std::move(*decoded);
  }
  const auto* field_wow64 = object.Find("wow64");
  if (field_wow64 == nullptr) return base::unexpected(PersonaValidationError{path + "/wow64", "A required property is absent"});
  if (field_wow64 != nullptr) {
    auto decoded = Decode38(*field_wow64, path + "/wow64");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wow64 = std::move(*decoded);
  }
  return value;
}

base::Value Encode31(const persona_generated::PersonaObject31& value) {
  base::DictValue object;
  object.Set("name", Encode32(value.name));
  object.Set("platformVersion", Encode33(value.platform_version));
  object.Set("architecture", Encode34(value.architecture));
  object.Set("bitness", Encode37(value.bitness));
  object.Set("wow64", Encode38(value.wow64));
  return base::Value(std::move(object));
}

base::expected<persona_generated::PersonaUnion4, PersonaValidationError> Decode4(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode5(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion4{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode11(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion4{std::in_place_index<1>, std::move(*decoded)};
  }
  if (auto decoded = Decode17(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion4{std::in_place_index<2>, std::move(*decoded)};
  }
  if (auto decoded = Decode23(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion4{std::in_place_index<3>, std::move(*decoded)};
  }
  if (auto decoded = Decode31(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion4{std::in_place_index<4>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode4(const persona_generated::PersonaUnion4& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject5>) return Encode5(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject11>) return Encode11(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject17>) return Encode17(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject23>) return Encode23(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject31>) return Encode31(selected);
  }, value);
}

base::expected<double, PersonaValidationError> Decode40(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 4096.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode40(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode43(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 2.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode43(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode44(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode45(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 8.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode46(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 16.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode47(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode42(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode43(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode44(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode45(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode46(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode47(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode42(const double& value) {
  return Encode43(value);
}

base::expected<std::monostate, PersonaValidationError> Decode48(const base::Value& input, const std::string& path) {
  if (!input.is_none()) return base::unexpected(PersonaValidationError{path, "Expected null"});
  return std::monostate{};
}

base::Value Encode48(const std::monostate&) {
  return base::Value();
}

base::expected<persona_generated::PersonaUnion41, PersonaValidationError> Decode41(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode42(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion41{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode48(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion41{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode41(const persona_generated::PersonaUnion41& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, double>) return Encode42(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, std::monostate>) return Encode48(selected);
  }, value);
}

base::expected<double, PersonaValidationError> Decode51(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 0.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode51(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode52(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 1.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode53(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 2.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode54(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 3.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode55(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode50(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode51(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode52(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode53(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode54(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode55(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode50(const double& value) {
  return Encode51(value);
}

base::expected<std::monostate, PersonaValidationError> Decode56(const base::Value& input, const std::string& path) {
  if (!input.is_none()) return base::unexpected(PersonaValidationError{path, "Expected null"});
  return std::monostate{};
}

base::Value Encode56(const std::monostate&) {
  return base::Value();
}

base::expected<persona_generated::PersonaUnion49, PersonaValidationError> Decode49(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode50(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion49{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode56(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion49{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode49(const persona_generated::PersonaUnion49& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, double>) return Encode50(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, std::monostate>) return Encode56(selected);
  }, value);
}

base::expected<persona_generated::PersonaObject39, PersonaValidationError> Decode39(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "concurrency" && entry.first != "deviceMemoryGiB" && entry.first != "cpuPerformance") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject39 value{};
  const auto* field_concurrency = object.Find("concurrency");
  if (field_concurrency == nullptr) return base::unexpected(PersonaValidationError{path + "/concurrency", "A required property is absent"});
  if (field_concurrency != nullptr) {
    auto decoded = Decode40(*field_concurrency, path + "/concurrency");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.concurrency = std::move(*decoded);
  }
  const auto* field_device_memory_gi_b = object.Find("deviceMemoryGiB");
  if (field_device_memory_gi_b == nullptr) return base::unexpected(PersonaValidationError{path + "/deviceMemoryGiB", "A required property is absent"});
  if (field_device_memory_gi_b != nullptr) {
    auto decoded = Decode41(*field_device_memory_gi_b, path + "/deviceMemoryGiB");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_memory_gi_b = std::move(*decoded);
  }
  const auto* field_cpu_performance = object.Find("cpuPerformance");
  if (field_cpu_performance != nullptr) {
    auto decoded = Decode49(*field_cpu_performance, path + "/cpuPerformance");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.cpu_performance = std::move(*decoded);
  }
  return value;
}

base::Value Encode39(const persona_generated::PersonaObject39& value) {
  base::DictValue object;
  object.Set("concurrency", Encode40(value.concurrency));
  object.Set("deviceMemoryGiB", Encode41(value.device_memory_gi_b));
  if (value.cpu_performance.has_value()) object.Set("cpuPerformance", Encode49(*value.cpu_performance));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode58(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode58(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode59(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode59(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode60(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode60(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode61(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode61(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode63(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode63(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode64(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode65(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode62(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode63(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode64(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode65(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode62(const double& value) {
  return Encode63(value);
}

base::expected<double, PersonaValidationError> Decode67(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode67(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode68(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode69(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode66(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode67(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode68(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode69(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode66(const double& value) {
  return Encode67(value);
}

base::expected<double, PersonaValidationError> Decode70(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 0.25) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 8.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode70(const double& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject57, PersonaValidationError> Decode57(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "width" && entry.first != "height" && entry.first != "availableWidth" && entry.first != "availableHeight" && entry.first != "colorDepth" && entry.first != "pixelDepth" && entry.first != "devicePixelRatio") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject57 value{};
  const auto* field_width = object.Find("width");
  if (field_width == nullptr) return base::unexpected(PersonaValidationError{path + "/width", "A required property is absent"});
  if (field_width != nullptr) {
    auto decoded = Decode58(*field_width, path + "/width");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.width = std::move(*decoded);
  }
  const auto* field_height = object.Find("height");
  if (field_height == nullptr) return base::unexpected(PersonaValidationError{path + "/height", "A required property is absent"});
  if (field_height != nullptr) {
    auto decoded = Decode59(*field_height, path + "/height");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.height = std::move(*decoded);
  }
  const auto* field_available_width = object.Find("availableWidth");
  if (field_available_width == nullptr) return base::unexpected(PersonaValidationError{path + "/availableWidth", "A required property is absent"});
  if (field_available_width != nullptr) {
    auto decoded = Decode60(*field_available_width, path + "/availableWidth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_width = std::move(*decoded);
  }
  const auto* field_available_height = object.Find("availableHeight");
  if (field_available_height == nullptr) return base::unexpected(PersonaValidationError{path + "/availableHeight", "A required property is absent"});
  if (field_available_height != nullptr) {
    auto decoded = Decode61(*field_available_height, path + "/availableHeight");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_height = std::move(*decoded);
  }
  const auto* field_color_depth = object.Find("colorDepth");
  if (field_color_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/colorDepth", "A required property is absent"});
  if (field_color_depth != nullptr) {
    auto decoded = Decode62(*field_color_depth, path + "/colorDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_depth = std::move(*decoded);
  }
  const auto* field_pixel_depth = object.Find("pixelDepth");
  if (field_pixel_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/pixelDepth", "A required property is absent"});
  if (field_pixel_depth != nullptr) {
    auto decoded = Decode66(*field_pixel_depth, path + "/pixelDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pixel_depth = std::move(*decoded);
  }
  const auto* field_device_pixel_ratio = object.Find("devicePixelRatio");
  if (field_device_pixel_ratio == nullptr) return base::unexpected(PersonaValidationError{path + "/devicePixelRatio", "A required property is absent"});
  if (field_device_pixel_ratio != nullptr) {
    auto decoded = Decode70(*field_device_pixel_ratio, path + "/devicePixelRatio");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_pixel_ratio = std::move(*decoded);
  }
  if (!(value.available_width <= value.width)) return base::unexpected(PersonaValidationError{path, "Required relation availableWidth atMost width does not hold"});
  if (!(value.available_height <= value.height)) return base::unexpected(PersonaValidationError{path, "Required relation availableHeight atMost height does not hold"});
  if (!(value.pixel_depth == value.color_depth)) return base::unexpected(PersonaValidationError{path, "Required relation pixelDepth equal colorDepth does not hold"});
  return value;
}

base::Value Encode57(const persona_generated::PersonaObject57& value) {
  base::DictValue object;
  object.Set("width", Encode58(value.width));
  object.Set("height", Encode59(value.height));
  object.Set("availableWidth", Encode60(value.available_width));
  object.Set("availableHeight", Encode61(value.available_height));
  object.Set("colorDepth", Encode62(value.color_depth));
  object.Set("pixelDepth", Encode66(value.pixel_depth));
  object.Set("devicePixelRatio", Encode70(value.device_pixel_ratio));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode73(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode73(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode74(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("none", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode74(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode75(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode75(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject72, PersonaValidationError> Decode72(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxTouchPoints" && entry.first != "pointer" && entry.first != "hover") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject72 value{};
  const auto* field_max_touch_points = object.Find("maxTouchPoints");
  if (field_max_touch_points == nullptr) return base::unexpected(PersonaValidationError{path + "/maxTouchPoints", "A required property is absent"});
  if (field_max_touch_points != nullptr) {
    auto decoded = Decode73(*field_max_touch_points, path + "/maxTouchPoints");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_touch_points = std::move(*decoded);
  }
  const auto* field_pointer = object.Find("pointer");
  if (field_pointer == nullptr) return base::unexpected(PersonaValidationError{path + "/pointer", "A required property is absent"});
  if (field_pointer != nullptr) {
    auto decoded = Decode74(*field_pointer, path + "/pointer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pointer = std::move(*decoded);
  }
  const auto* field_hover = object.Find("hover");
  if (field_hover == nullptr) return base::unexpected(PersonaValidationError{path + "/hover", "A required property is absent"});
  if (field_hover != nullptr) {
    auto decoded = Decode75(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::Value Encode72(const persona_generated::PersonaObject72& value) {
  base::DictValue object;
  object.Set("maxTouchPoints", Encode73(value.max_touch_points));
  object.Set("pointer", Encode74(value.pointer));
  object.Set("hover", Encode75(value.hover));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode77(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode77(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode79(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("coarse", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode79(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode80(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("fine", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode78(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode79(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode80(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode78(const std::string& value) {
  return Encode79(value);
}

base::expected<bool, PersonaValidationError> Decode81(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode81(const bool& value) {
  return base::Value(value);
}

base::expected<persona_generated::PersonaObject76, PersonaValidationError> Decode76(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxTouchPoints" && entry.first != "pointer" && entry.first != "hover") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject76 value{};
  const auto* field_max_touch_points = object.Find("maxTouchPoints");
  if (field_max_touch_points == nullptr) return base::unexpected(PersonaValidationError{path + "/maxTouchPoints", "A required property is absent"});
  if (field_max_touch_points != nullptr) {
    auto decoded = Decode77(*field_max_touch_points, path + "/maxTouchPoints");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_touch_points = std::move(*decoded);
  }
  const auto* field_pointer = object.Find("pointer");
  if (field_pointer == nullptr) return base::unexpected(PersonaValidationError{path + "/pointer", "A required property is absent"});
  if (field_pointer != nullptr) {
    auto decoded = Decode78(*field_pointer, path + "/pointer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pointer = std::move(*decoded);
  }
  const auto* field_hover = object.Find("hover");
  if (field_hover == nullptr) return base::unexpected(PersonaValidationError{path + "/hover", "A required property is absent"});
  if (field_hover != nullptr) {
    auto decoded = Decode81(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::Value Encode76(const persona_generated::PersonaObject76& value) {
  base::DictValue object;
  object.Set("maxTouchPoints", Encode77(value.max_touch_points));
  object.Set("pointer", Encode78(value.pointer));
  object.Set("hover", Encode81(value.hover));
  return base::Value(std::move(object));
}

base::expected<persona_generated::PersonaUnion71, PersonaValidationError> Decode71(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode72(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion71{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode76(input, path); decoded.has_value()) {
    return persona_generated::PersonaUnion71{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode71(const persona_generated::PersonaUnion71& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject72>) return Encode72(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, persona_generated::PersonaObject76>) return Encode76(selected);
  }, value);
}

base::expected<persona_generated::PersonaObject0, PersonaValidationError> Decode0(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "schemaVersion" && entry.first != "id" && entry.first != "browserVersion" && entry.first != "operatingSystem" && entry.first != "hardware" && entry.first != "display" && entry.first != "input") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  persona_generated::PersonaObject0 value{};
  const auto* field_schema_version = object.Find("schemaVersion");
  if (field_schema_version == nullptr) return base::unexpected(PersonaValidationError{path + "/schemaVersion", "A required property is absent"});
  if (field_schema_version != nullptr) {
    auto decoded = Decode1(*field_schema_version, path + "/schemaVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.schema_version = std::move(*decoded);
  }
  const auto* field_id = object.Find("id");
  if (field_id == nullptr) return base::unexpected(PersonaValidationError{path + "/id", "A required property is absent"});
  if (field_id != nullptr) {
    auto decoded = Decode2(*field_id, path + "/id");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.id = std::move(*decoded);
  }
  const auto* field_browser_version = object.Find("browserVersion");
  if (field_browser_version == nullptr) return base::unexpected(PersonaValidationError{path + "/browserVersion", "A required property is absent"});
  if (field_browser_version != nullptr) {
    auto decoded = Decode3(*field_browser_version, path + "/browserVersion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.browser_version = std::move(*decoded);
  }
  const auto* field_operating_system = object.Find("operatingSystem");
  if (field_operating_system == nullptr) return base::unexpected(PersonaValidationError{path + "/operatingSystem", "A required property is absent"});
  if (field_operating_system != nullptr) {
    auto decoded = Decode4(*field_operating_system, path + "/operatingSystem");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.operating_system = std::move(*decoded);
  }
  const auto* field_hardware = object.Find("hardware");
  if (field_hardware == nullptr) return base::unexpected(PersonaValidationError{path + "/hardware", "A required property is absent"});
  if (field_hardware != nullptr) {
    auto decoded = Decode39(*field_hardware, path + "/hardware");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hardware = std::move(*decoded);
  }
  const auto* field_display = object.Find("display");
  if (field_display == nullptr) return base::unexpected(PersonaValidationError{path + "/display", "A required property is absent"});
  if (field_display != nullptr) {
    auto decoded = Decode57(*field_display, path + "/display");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.display = std::move(*decoded);
  }
  const auto* field_input = object.Find("input");
  if (field_input == nullptr) return base::unexpected(PersonaValidationError{path + "/input", "A required property is absent"});
  if (field_input != nullptr) {
    auto decoded = Decode71(*field_input, path + "/input");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.input = std::move(*decoded);
  }
  return value;
}

base::Value Encode0(const persona_generated::PersonaObject0& value) {
  base::DictValue object;
  object.Set("schemaVersion", Encode1(value.schema_version));
  object.Set("id", Encode2(value.id));
  object.Set("browserVersion", Encode3(value.browser_version));
  object.Set("operatingSystem", Encode4(value.operating_system));
  object.Set("hardware", Encode39(value.hardware));
  object.Set("display", Encode57(value.display));
  object.Set("input", Encode71(value.input));
  return base::Value(std::move(object));
}

}  // namespace
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input) { return Decode0(input, "$"); }
base::Value EncodePersona(const Persona& value) { return Encode0(value); }
std::string_view PersonaSchemaIdentity() { return "fb0a103254486908ad0e21b79ea4309e1e1a915f1cd550df660e23a580d86b55"; }
}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#include "xrio/common/persona.h"
#include <cmath>
#include <cstddef>
#include <limits>
#include <type_traits>
#include <utility>
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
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
  if (value.size() > 64 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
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
  if (value.size() > 22 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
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
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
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

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode5(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaOperatingSystem value{};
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

base::Value Encode5(const PersonaOperatingSystem& value) {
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

base::expected<std::string, PersonaValidationError> Decode13(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode14(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode15(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("32", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<bool, PersonaValidationError> Decode16(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode11(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaOperatingSystem value{};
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

base::expected<std::string, PersonaValidationError> Decode18(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("windows", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode19(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode20(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arm", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode21(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<bool, PersonaValidationError> Decode22(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode17(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaOperatingSystem value{};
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

base::expected<std::string, PersonaValidationError> Decode24(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("macos", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode25(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})\\.(?:0|[1-9][0-9]{0,4})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode27(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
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

base::expected<std::string, PersonaValidationError> Decode29(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<bool, PersonaValidationError> Decode30(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode23(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaOperatingSystem value{};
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

base::expected<std::string, PersonaValidationError> Decode32(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("linux", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode33(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("", 0)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode35(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x86", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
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

base::expected<std::string, PersonaValidationError> Decode37(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("64", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<bool, PersonaValidationError> Decode38(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode31(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "platformVersion" && entry.first != "architecture" && entry.first != "bitness" && entry.first != "wow64") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaOperatingSystem value{};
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

base::expected<PersonaOperatingSystem, PersonaValidationError> Decode4(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode5(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode11(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode17(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode23(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode31(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode4(const PersonaOperatingSystem& value) {
  return Encode5(value);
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

base::expected<std::variant<double, std::monostate>, PersonaValidationError> Decode41(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode42(input, path); decoded.has_value()) {
    return std::variant<double, std::monostate>{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode48(input, path); decoded.has_value()) {
    return std::variant<double, std::monostate>{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode41(const std::variant<double, std::monostate>& value) {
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

base::expected<std::variant<double, std::monostate>, PersonaValidationError> Decode49(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode50(input, path); decoded.has_value()) {
    return std::variant<double, std::monostate>{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode56(input, path); decoded.has_value()) {
    return std::variant<double, std::monostate>{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode49(const std::variant<double, std::monostate>& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, double>) return Encode50(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, std::monostate>) return Encode56(selected);
  }, value);
}

base::expected<double, PersonaValidationError> Decode57(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1073741824.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 4398046511104.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode57(const double& value) {
  return base::Value(value);
}

base::expected<PersonaHardware, PersonaValidationError> Decode39(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "concurrency" && entry.first != "deviceMemory" && entry.first != "cpuPerformance" && entry.first != "physicalMemory") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaHardware value{};
  const auto* field_concurrency = object.Find("concurrency");
  if (field_concurrency == nullptr) return base::unexpected(PersonaValidationError{path + "/concurrency", "A required property is absent"});
  if (field_concurrency != nullptr) {
    auto decoded = Decode40(*field_concurrency, path + "/concurrency");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.concurrency = std::move(*decoded);
  }
  const auto* field_device_memory = object.Find("deviceMemory");
  if (field_device_memory == nullptr) return base::unexpected(PersonaValidationError{path + "/deviceMemory", "A required property is absent"});
  if (field_device_memory != nullptr) {
    auto decoded = Decode41(*field_device_memory, path + "/deviceMemory");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_memory = std::move(*decoded);
  }
  const auto* field_cpu_performance = object.Find("cpuPerformance");
  if (field_cpu_performance != nullptr) {
    auto decoded = Decode49(*field_cpu_performance, path + "/cpuPerformance");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.cpu_performance = std::move(*decoded);
  }
  const auto* field_physical_memory = object.Find("physicalMemory");
  if (field_physical_memory != nullptr) {
    auto decoded = Decode57(*field_physical_memory, path + "/physicalMemory");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.physical_memory = std::move(*decoded);
  }
  return value;
}

base::Value Encode39(const PersonaHardware& value) {
  base::DictValue object;
  object.Set("concurrency", Encode40(value.concurrency));
  object.Set("deviceMemory", Encode41(value.device_memory));
  if (value.cpu_performance.has_value()) object.Set("cpuPerformance", Encode49(*value.cpu_performance));
  if (value.physical_memory.has_value()) object.Set("physicalMemory", Encode57(*value.physical_memory));
  return base::Value(std::move(object));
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

base::expected<double, PersonaValidationError> Decode62(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode62(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode63(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode63(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode64(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode64(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode66(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode66(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode67(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode68(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode65(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode66(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode67(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode68(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode65(const double& value) {
  return Encode66(value);
}

base::expected<double, PersonaValidationError> Decode70(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode70(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode71(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode72(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode69(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode70(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode71(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode72(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode69(const double& value) {
  return Encode70(value);
}

base::expected<double, PersonaValidationError> Decode73(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 0.25) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 8.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode73(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode74(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 2.25) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode74(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode75(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 5.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode75(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode77(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("srgb", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode77(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode78(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("p3", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode79(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("rec2020", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode76(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode77(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode78(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode79(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode76(const std::string& value) {
  return Encode77(value);
}

base::expected<bool, PersonaValidationError> Decode80(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode80(const bool& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode81(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^(?:[!-~](?:[ -~]{0,125}[!-~])?)?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 127 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode81(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode82(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode82(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaDisplay, PersonaValidationError> Decode58(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "width" && entry.first != "height" && entry.first != "availableWidth" && entry.first != "availableHeight" && entry.first != "availableLeft" && entry.first != "availableTop" && entry.first != "colorDepth" && entry.first != "pixelDepth" && entry.first != "devicePixelRatio" && entry.first != "textScale" && entry.first != "systemScale" && entry.first != "colorGamut" && entry.first != "highDynamicRange" && entry.first != "label" && entry.first != "isInternal") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaDisplay value{};
  const auto* field_width = object.Find("width");
  if (field_width == nullptr) return base::unexpected(PersonaValidationError{path + "/width", "A required property is absent"});
  if (field_width != nullptr) {
    auto decoded = Decode59(*field_width, path + "/width");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.width = std::move(*decoded);
  }
  const auto* field_height = object.Find("height");
  if (field_height == nullptr) return base::unexpected(PersonaValidationError{path + "/height", "A required property is absent"});
  if (field_height != nullptr) {
    auto decoded = Decode60(*field_height, path + "/height");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.height = std::move(*decoded);
  }
  const auto* field_available_width = object.Find("availableWidth");
  if (field_available_width == nullptr) return base::unexpected(PersonaValidationError{path + "/availableWidth", "A required property is absent"});
  if (field_available_width != nullptr) {
    auto decoded = Decode61(*field_available_width, path + "/availableWidth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_width = std::move(*decoded);
  }
  const auto* field_available_height = object.Find("availableHeight");
  if (field_available_height == nullptr) return base::unexpected(PersonaValidationError{path + "/availableHeight", "A required property is absent"});
  if (field_available_height != nullptr) {
    auto decoded = Decode62(*field_available_height, path + "/availableHeight");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_height = std::move(*decoded);
  }
  const auto* field_available_left = object.Find("availableLeft");
  if (field_available_left == nullptr) return base::unexpected(PersonaValidationError{path + "/availableLeft", "A required property is absent"});
  if (field_available_left != nullptr) {
    auto decoded = Decode63(*field_available_left, path + "/availableLeft");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_left = std::move(*decoded);
  }
  const auto* field_available_top = object.Find("availableTop");
  if (field_available_top == nullptr) return base::unexpected(PersonaValidationError{path + "/availableTop", "A required property is absent"});
  if (field_available_top != nullptr) {
    auto decoded = Decode64(*field_available_top, path + "/availableTop");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_top = std::move(*decoded);
  }
  const auto* field_color_depth = object.Find("colorDepth");
  if (field_color_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/colorDepth", "A required property is absent"});
  if (field_color_depth != nullptr) {
    auto decoded = Decode65(*field_color_depth, path + "/colorDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_depth = std::move(*decoded);
  }
  const auto* field_pixel_depth = object.Find("pixelDepth");
  if (field_pixel_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/pixelDepth", "A required property is absent"});
  if (field_pixel_depth != nullptr) {
    auto decoded = Decode69(*field_pixel_depth, path + "/pixelDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pixel_depth = std::move(*decoded);
  }
  const auto* field_device_pixel_ratio = object.Find("devicePixelRatio");
  if (field_device_pixel_ratio == nullptr) return base::unexpected(PersonaValidationError{path + "/devicePixelRatio", "A required property is absent"});
  if (field_device_pixel_ratio != nullptr) {
    auto decoded = Decode73(*field_device_pixel_ratio, path + "/devicePixelRatio");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_pixel_ratio = std::move(*decoded);
  }
  const auto* field_text_scale = object.Find("textScale");
  if (field_text_scale != nullptr) {
    auto decoded = Decode74(*field_text_scale, path + "/textScale");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.text_scale = std::move(*decoded);
  }
  const auto* field_system_scale = object.Find("systemScale");
  if (field_system_scale != nullptr) {
    auto decoded = Decode75(*field_system_scale, path + "/systemScale");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.system_scale = std::move(*decoded);
  }
  const auto* field_color_gamut = object.Find("colorGamut");
  if (field_color_gamut == nullptr) return base::unexpected(PersonaValidationError{path + "/colorGamut", "A required property is absent"});
  if (field_color_gamut != nullptr) {
    auto decoded = Decode76(*field_color_gamut, path + "/colorGamut");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_gamut = std::move(*decoded);
  }
  const auto* field_high_dynamic_range = object.Find("highDynamicRange");
  if (field_high_dynamic_range == nullptr) return base::unexpected(PersonaValidationError{path + "/highDynamicRange", "A required property is absent"});
  if (field_high_dynamic_range != nullptr) {
    auto decoded = Decode80(*field_high_dynamic_range, path + "/highDynamicRange");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.high_dynamic_range = std::move(*decoded);
  }
  const auto* field_label = object.Find("label");
  if (field_label != nullptr) {
    auto decoded = Decode81(*field_label, path + "/label");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.label = std::move(*decoded);
  }
  const auto* field_is_internal = object.Find("isInternal");
  if (field_is_internal != nullptr) {
    auto decoded = Decode82(*field_is_internal, path + "/isInternal");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.is_internal = std::move(*decoded);
  }
  if (!(value.available_width <= value.width)) return base::unexpected(PersonaValidationError{path, "Required relation availableWidth atMost width does not hold"});
  if (!(value.available_height <= value.height)) return base::unexpected(PersonaValidationError{path, "Required relation availableHeight atMost height does not hold"});
  if (!(value.pixel_depth == value.color_depth)) return base::unexpected(PersonaValidationError{path, "Required relation pixelDepth equal colorDepth does not hold"});
  return value;
}

base::Value Encode58(const PersonaDisplay& value) {
  base::DictValue object;
  object.Set("width", Encode59(value.width));
  object.Set("height", Encode60(value.height));
  object.Set("availableWidth", Encode61(value.available_width));
  object.Set("availableHeight", Encode62(value.available_height));
  object.Set("availableLeft", Encode63(value.available_left));
  object.Set("availableTop", Encode64(value.available_top));
  object.Set("colorDepth", Encode65(value.color_depth));
  object.Set("pixelDepth", Encode69(value.pixel_depth));
  object.Set("devicePixelRatio", Encode73(value.device_pixel_ratio));
  if (value.text_scale.has_value()) object.Set("textScale", Encode74(*value.text_scale));
  if (value.system_scale.has_value()) object.Set("systemScale", Encode75(*value.system_scale));
  object.Set("colorGamut", Encode76(value.color_gamut));
  object.Set("highDynamicRange", Encode80(value.high_dynamic_range));
  if (value.label.has_value()) object.Set("label", Encode81(*value.label));
  if (value.is_internal.has_value()) object.Set("isInternal", Encode82(*value.is_internal));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode85(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode85(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode86(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("none", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode86(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode87(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode87(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaInput, PersonaValidationError> Decode84(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxTouchPoints" && entry.first != "pointer" && entry.first != "hover") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaInput value{};
  const auto* field_max_touch_points = object.Find("maxTouchPoints");
  if (field_max_touch_points == nullptr) return base::unexpected(PersonaValidationError{path + "/maxTouchPoints", "A required property is absent"});
  if (field_max_touch_points != nullptr) {
    auto decoded = Decode85(*field_max_touch_points, path + "/maxTouchPoints");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_touch_points = std::move(*decoded);
  }
  const auto* field_pointer = object.Find("pointer");
  if (field_pointer == nullptr) return base::unexpected(PersonaValidationError{path + "/pointer", "A required property is absent"});
  if (field_pointer != nullptr) {
    auto decoded = Decode86(*field_pointer, path + "/pointer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pointer = std::move(*decoded);
  }
  const auto* field_hover = object.Find("hover");
  if (field_hover == nullptr) return base::unexpected(PersonaValidationError{path + "/hover", "A required property is absent"});
  if (field_hover != nullptr) {
    auto decoded = Decode87(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::Value Encode84(const PersonaInput& value) {
  base::DictValue object;
  object.Set("maxTouchPoints", Encode85(value.max_touch_points));
  object.Set("pointer", Encode86(value.pointer));
  object.Set("hover", Encode87(value.hover));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode89(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode91(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("coarse", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode92(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("fine", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode90(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode91(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode92(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::expected<bool, PersonaValidationError> Decode93(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::expected<PersonaInput, PersonaValidationError> Decode88(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxTouchPoints" && entry.first != "pointer" && entry.first != "hover") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaInput value{};
  const auto* field_max_touch_points = object.Find("maxTouchPoints");
  if (field_max_touch_points == nullptr) return base::unexpected(PersonaValidationError{path + "/maxTouchPoints", "A required property is absent"});
  if (field_max_touch_points != nullptr) {
    auto decoded = Decode89(*field_max_touch_points, path + "/maxTouchPoints");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_touch_points = std::move(*decoded);
  }
  const auto* field_pointer = object.Find("pointer");
  if (field_pointer == nullptr) return base::unexpected(PersonaValidationError{path + "/pointer", "A required property is absent"});
  if (field_pointer != nullptr) {
    auto decoded = Decode90(*field_pointer, path + "/pointer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pointer = std::move(*decoded);
  }
  const auto* field_hover = object.Find("hover");
  if (field_hover == nullptr) return base::unexpected(PersonaValidationError{path + "/hover", "A required property is absent"});
  if (field_hover != nullptr) {
    auto decoded = Decode93(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::expected<PersonaInput, PersonaValidationError> Decode83(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode84(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode88(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode83(const PersonaInput& value) {
  return Encode84(value);
}

base::expected<std::string, PersonaValidationError> Decode96(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("maximized", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode96(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode97(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode97(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaWindowMaximized, PersonaValidationError> Decode95(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "state" && entry.first != "bookmarksBar") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaWindowMaximized value{};
  const auto* field_state = object.Find("state");
  if (field_state == nullptr) return base::unexpected(PersonaValidationError{path + "/state", "A required property is absent"});
  if (field_state != nullptr) {
    auto decoded = Decode96(*field_state, path + "/state");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.state = std::move(*decoded);
  }
  const auto* field_bookmarks_bar = object.Find("bookmarksBar");
  if (field_bookmarks_bar == nullptr) return base::unexpected(PersonaValidationError{path + "/bookmarksBar", "A required property is absent"});
  if (field_bookmarks_bar != nullptr) {
    auto decoded = Decode97(*field_bookmarks_bar, path + "/bookmarksBar");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bookmarks_bar = std::move(*decoded);
  }
  return value;
}

base::Value Encode95(const PersonaWindowMaximized& value) {
  base::DictValue object;
  object.Set("state", Encode96(value.state));
  object.Set("bookmarksBar", Encode97(value.bookmarks_bar));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode99(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("normal", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode99(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode100(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode100(const bool& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode101(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < -32768.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode101(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode102(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < -32768.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode102(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode103(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode103(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode104(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode104(const double& value) {
  return base::Value(value);
}

base::expected<PersonaWindowNormal, PersonaValidationError> Decode98(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "state" && entry.first != "bookmarksBar" && entry.first != "x" && entry.first != "y" && entry.first != "width" && entry.first != "height") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaWindowNormal value{};
  const auto* field_state = object.Find("state");
  if (field_state == nullptr) return base::unexpected(PersonaValidationError{path + "/state", "A required property is absent"});
  if (field_state != nullptr) {
    auto decoded = Decode99(*field_state, path + "/state");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.state = std::move(*decoded);
  }
  const auto* field_bookmarks_bar = object.Find("bookmarksBar");
  if (field_bookmarks_bar == nullptr) return base::unexpected(PersonaValidationError{path + "/bookmarksBar", "A required property is absent"});
  if (field_bookmarks_bar != nullptr) {
    auto decoded = Decode100(*field_bookmarks_bar, path + "/bookmarksBar");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bookmarks_bar = std::move(*decoded);
  }
  const auto* field_x = object.Find("x");
  if (field_x == nullptr) return base::unexpected(PersonaValidationError{path + "/x", "A required property is absent"});
  if (field_x != nullptr) {
    auto decoded = Decode101(*field_x, path + "/x");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.x = std::move(*decoded);
  }
  const auto* field_y = object.Find("y");
  if (field_y == nullptr) return base::unexpected(PersonaValidationError{path + "/y", "A required property is absent"});
  if (field_y != nullptr) {
    auto decoded = Decode102(*field_y, path + "/y");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.y = std::move(*decoded);
  }
  const auto* field_width = object.Find("width");
  if (field_width == nullptr) return base::unexpected(PersonaValidationError{path + "/width", "A required property is absent"});
  if (field_width != nullptr) {
    auto decoded = Decode103(*field_width, path + "/width");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.width = std::move(*decoded);
  }
  const auto* field_height = object.Find("height");
  if (field_height == nullptr) return base::unexpected(PersonaValidationError{path + "/height", "A required property is absent"});
  if (field_height != nullptr) {
    auto decoded = Decode104(*field_height, path + "/height");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.height = std::move(*decoded);
  }
  return value;
}

base::Value Encode98(const PersonaWindowNormal& value) {
  base::DictValue object;
  object.Set("state", Encode99(value.state));
  object.Set("bookmarksBar", Encode100(value.bookmarks_bar));
  object.Set("x", Encode101(value.x));
  object.Set("y", Encode102(value.y));
  object.Set("width", Encode103(value.width));
  object.Set("height", Encode104(value.height));
  return base::Value(std::move(object));
}

base::expected<PersonaWindow, PersonaValidationError> Decode94(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode95(input, path); decoded.has_value()) {
    return PersonaWindow{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode98(input, path); decoded.has_value()) {
    return PersonaWindow{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode94(const PersonaWindow& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, PersonaWindowMaximized>) return Encode95(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, PersonaWindowNormal>) return Encode98(selected);
  }, value);
}

base::expected<std::string, PersonaValidationError> Decode107(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("light", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode107(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode108(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("dark", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode106(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode107(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode108(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode106(const std::string& value) {
  return Encode107(value);
}

base::expected<bool, PersonaValidationError> Decode109(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode109(const bool& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode110(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode110(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaPreferences, PersonaValidationError> Decode105(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "colorScheme" && entry.first != "reducedMotion" && entry.first != "reducedTransparency") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaPreferences value{};
  const auto* field_color_scheme = object.Find("colorScheme");
  if (field_color_scheme == nullptr) return base::unexpected(PersonaValidationError{path + "/colorScheme", "A required property is absent"});
  if (field_color_scheme != nullptr) {
    auto decoded = Decode106(*field_color_scheme, path + "/colorScheme");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_scheme = std::move(*decoded);
  }
  const auto* field_reduced_motion = object.Find("reducedMotion");
  if (field_reduced_motion == nullptr) return base::unexpected(PersonaValidationError{path + "/reducedMotion", "A required property is absent"});
  if (field_reduced_motion != nullptr) {
    auto decoded = Decode109(*field_reduced_motion, path + "/reducedMotion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.reduced_motion = std::move(*decoded);
  }
  const auto* field_reduced_transparency = object.Find("reducedTransparency");
  if (field_reduced_transparency == nullptr) return base::unexpected(PersonaValidationError{path + "/reducedTransparency", "A required property is absent"});
  if (field_reduced_transparency != nullptr) {
    auto decoded = Decode110(*field_reduced_transparency, path + "/reducedTransparency");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.reduced_transparency = std::move(*decoded);
  }
  return value;
}

base::Value Encode105(const PersonaPreferences& value) {
  base::DictValue object;
  object.Set("colorScheme", Encode106(value.color_scheme));
  object.Set("reducedMotion", Encode109(value.reduced_motion));
  object.Set("reducedTransparency", Encode110(value.reduced_transparency));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode114(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arabic", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode114(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode115(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("bangla", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode116(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("canadianAboriginal", 18)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode117(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("cherokee", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode118(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("chineseSimplified", 17)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode119(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("chineseTraditional", 18)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode120(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("devanagari", 10)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode121(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("ethiopic", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode122(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("gujarati", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode123(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("gurmukhi", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode124(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hebrew", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode125(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("japanese", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode126(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("kannada", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode127(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("khmer", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode128(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("korean", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode129(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("lao", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode130(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("malayalam", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode131(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("odia", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode132(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("panEuropean", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode133(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("sinhala", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode134(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("syriac", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode135(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("tamil", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode136(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("telugu", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode137(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("thai", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode113(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode114(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode115(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode116(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode117(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode118(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode119(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode120(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode121(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode122(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode123(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode124(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode125(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode126(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode127(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode128(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode129(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode130(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode131(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode132(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode133(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode134(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode135(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode136(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode137(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode113(const std::string& value) {
  return Encode114(value);
}

base::expected<std::vector<std::string>, PersonaValidationError> Decode112(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 24) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<std::string> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode113(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  for (std::size_t first = 0; first < value.size(); ++first) {
    for (std::size_t second = first + 1; second < value.size(); ++second) {
      if (value[first] == value[second]) return base::unexpected(PersonaValidationError{path, "The list repeats an item"});
    }
  }
  return value;
}

base::Value Encode112(const std::vector<std::string>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode113(item));
  return base::Value(std::move(list));
}

base::expected<std::string, PersonaValidationError> Decode139(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[A-Za-z0-9](?:[A-Za-z0-9 ._&'+-]{0,62}[A-Za-z0-9.])?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 64 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode139(const std::string& value) {
  return base::Value(value);
}

base::expected<std::vector<std::string>, PersonaValidationError> Decode138(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 256) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<std::string> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode139(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  for (std::size_t first = 0; first < value.size(); ++first) {
    for (std::size_t second = first + 1; second < value.size(); ++second) {
      if (value[first] == value[second]) return base::unexpected(PersonaValidationError{path, "The list repeats an item"});
    }
  }
  return value;
}

base::Value Encode138(const std::vector<std::string>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode139(item));
  return base::Value(std::move(list));
}

base::expected<PersonaFonts, PersonaValidationError> Decode111(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "packs" && entry.first != "extraFamilies") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaFonts value{};
  const auto* field_packs = object.Find("packs");
  if (field_packs == nullptr) return base::unexpected(PersonaValidationError{path + "/packs", "A required property is absent"});
  if (field_packs != nullptr) {
    auto decoded = Decode112(*field_packs, path + "/packs");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.packs = std::move(*decoded);
  }
  const auto* field_extra_families = object.Find("extraFamilies");
  if (field_extra_families == nullptr) return base::unexpected(PersonaValidationError{path + "/extraFamilies", "A required property is absent"});
  if (field_extra_families != nullptr) {
    auto decoded = Decode138(*field_extra_families, path + "/extraFamilies");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.extra_families = std::move(*decoded);
  }
  return value;
}

base::Value Encode111(const PersonaFonts& value) {
  base::DictValue object;
  object.Set("packs", Encode112(value.packs));
  object.Set("extraFamilies", Encode138(value.extra_families));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode143(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4318.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode143(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode144(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4098.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode145(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32902.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode146(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 1297040209.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode142(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode143(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode144(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode145(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode146(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode142(const double& value) {
  return Encode143(value);
}

base::expected<double, PersonaValidationError> Decode147(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 4294967295.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode147(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode148(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[!-+.-~-](?:[ -+.-~-]{0,125}[!-+.-~-])?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 127 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode148(const std::string& value) {
  return base::Value(value);
}

base::expected<PersonaGraphicsGpu, PersonaValidationError> Decode141(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "vendorId" && entry.first != "deviceId" && entry.first != "description") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaGraphicsGpu value{};
  const auto* field_vendor_id = object.Find("vendorId");
  if (field_vendor_id == nullptr) return base::unexpected(PersonaValidationError{path + "/vendorId", "A required property is absent"});
  if (field_vendor_id != nullptr) {
    auto decoded = Decode142(*field_vendor_id, path + "/vendorId");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.vendor_id = std::move(*decoded);
  }
  const auto* field_device_id = object.Find("deviceId");
  if (field_device_id == nullptr) return base::unexpected(PersonaValidationError{path + "/deviceId", "A required property is absent"});
  if (field_device_id != nullptr) {
    auto decoded = Decode147(*field_device_id, path + "/deviceId");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_id = std::move(*decoded);
  }
  const auto* field_description = object.Find("description");
  if (field_description == nullptr) return base::unexpected(PersonaValidationError{path + "/description", "A required property is absent"});
  if (field_description != nullptr) {
    auto decoded = Decode148(*field_description, path + "/description");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.description = std::move(*decoded);
  }
  return value;
}

base::Value Encode141(const PersonaGraphicsGpu& value) {
  base::DictValue object;
  object.Set("vendorId", Encode142(value.vendor_id));
  object.Set("deviceId", Encode147(value.device_id));
  object.Set("description", Encode148(value.description));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode151(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode151(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode152(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 8.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode153(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 16.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode154(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode150(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode151(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode152(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode153(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode154(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode150(const double& value) {
  return Encode151(value);
}

base::expected<PersonaGraphicsWebgl, PersonaValidationError> Decode149(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxSamples") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaGraphicsWebgl value{};
  const auto* field_max_samples = object.Find("maxSamples");
  if (field_max_samples == nullptr) return base::unexpected(PersonaValidationError{path + "/maxSamples", "A required property is absent"});
  if (field_max_samples != nullptr) {
    auto decoded = Decode150(*field_max_samples, path + "/maxSamples");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_samples = std::move(*decoded);
  }
  return value;
}

base::Value Encode149(const PersonaGraphicsWebgl& value) {
  base::DictValue object;
  object.Set("maxSamples", Encode150(value.max_samples));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode158(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 0.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode158(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode159(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode160(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 8.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode161(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 16.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode162(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode163(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 64.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode164(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 128.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode157(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode158(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode159(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode160(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode161(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode162(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode163(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode164(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode157(const double& value) {
  return Encode158(value);
}

base::expected<double, PersonaValidationError> Decode166(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 0.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode166(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode167(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode168(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 8.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode169(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 16.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode170(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode171(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 64.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode172(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 128.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode165(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode166(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode167(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode168(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode169(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode170(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode171(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode172(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode165(const double& value) {
  return Encode166(value);
}

base::expected<std::string, PersonaValidationError> Decode175(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("timestamp-query", 15)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode175(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode176(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("shader-f16", 10)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode177(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("subgroups", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode178(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("subgroup-size-control", 21)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode179(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("bgra8unorm-storage", 18)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode180(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("texture-formats-tier2", 21)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode181(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("texture-compression-unaligned", 29)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode174(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode175(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode176(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode177(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode178(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode179(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode180(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode181(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode174(const std::string& value) {
  return Encode175(value);
}

base::expected<std::vector<std::string>, PersonaValidationError> Decode173(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 7) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<std::string> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode174(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  for (std::size_t first = 0; first < value.size(); ++first) {
    for (std::size_t second = first + 1; second < value.size(); ++second) {
      if (value[first] == value[second]) return base::unexpected(PersonaValidationError{path, "The list repeats an item"});
    }
  }
  return value;
}

base::Value Encode173(const std::vector<std::string>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode174(item));
  return base::Value(std::move(list));
}

base::expected<PersonaGraphicsWebgpu, PersonaValidationError> Decode156(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "subgroupMinSize" && entry.first != "subgroupMaxSize" && entry.first != "optionalFeatures") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaGraphicsWebgpu value{};
  const auto* field_subgroup_min_size = object.Find("subgroupMinSize");
  if (field_subgroup_min_size == nullptr) return base::unexpected(PersonaValidationError{path + "/subgroupMinSize", "A required property is absent"});
  if (field_subgroup_min_size != nullptr) {
    auto decoded = Decode157(*field_subgroup_min_size, path + "/subgroupMinSize");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.subgroup_min_size = std::move(*decoded);
  }
  const auto* field_subgroup_max_size = object.Find("subgroupMaxSize");
  if (field_subgroup_max_size == nullptr) return base::unexpected(PersonaValidationError{path + "/subgroupMaxSize", "A required property is absent"});
  if (field_subgroup_max_size != nullptr) {
    auto decoded = Decode165(*field_subgroup_max_size, path + "/subgroupMaxSize");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.subgroup_max_size = std::move(*decoded);
  }
  const auto* field_optional_features = object.Find("optionalFeatures");
  if (field_optional_features == nullptr) return base::unexpected(PersonaValidationError{path + "/optionalFeatures", "A required property is absent"});
  if (field_optional_features != nullptr) {
    auto decoded = Decode173(*field_optional_features, path + "/optionalFeatures");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.optional_features = std::move(*decoded);
  }
  if (!(value.subgroup_min_size <= value.subgroup_max_size)) return base::unexpected(PersonaValidationError{path, "Required relation subgroupMinSize atMost subgroupMaxSize does not hold"});
  return value;
}

base::Value Encode156(const PersonaGraphicsWebgpu& value) {
  base::DictValue object;
  object.Set("subgroupMinSize", Encode157(value.subgroup_min_size));
  object.Set("subgroupMaxSize", Encode165(value.subgroup_max_size));
  object.Set("optionalFeatures", Encode173(value.optional_features));
  return base::Value(std::move(object));
}

base::expected<std::monostate, PersonaValidationError> Decode182(const base::Value& input, const std::string& path) {
  if (!input.is_none()) return base::unexpected(PersonaValidationError{path, "Expected null"});
  return std::monostate{};
}

base::Value Encode182(const std::monostate&) {
  return base::Value();
}

base::expected<std::variant<PersonaGraphicsWebgpu, std::monostate>, PersonaValidationError> Decode155(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode156(input, path); decoded.has_value()) {
    return std::variant<PersonaGraphicsWebgpu, std::monostate>{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode182(input, path); decoded.has_value()) {
    return std::variant<PersonaGraphicsWebgpu, std::monostate>{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode155(const std::variant<PersonaGraphicsWebgpu, std::monostate>& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, PersonaGraphicsWebgpu>) return Encode156(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, std::monostate>) return Encode182(selected);
  }, value);
}

base::expected<PersonaGraphics, PersonaValidationError> Decode140(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "gpu" && entry.first != "webgl" && entry.first != "webgpu") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaGraphics value{};
  const auto* field_gpu = object.Find("gpu");
  if (field_gpu == nullptr) return base::unexpected(PersonaValidationError{path + "/gpu", "A required property is absent"});
  if (field_gpu != nullptr) {
    auto decoded = Decode141(*field_gpu, path + "/gpu");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.gpu = std::move(*decoded);
  }
  const auto* field_webgl = object.Find("webgl");
  if (field_webgl == nullptr) return base::unexpected(PersonaValidationError{path + "/webgl", "A required property is absent"});
  if (field_webgl != nullptr) {
    auto decoded = Decode149(*field_webgl, path + "/webgl");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.webgl = std::move(*decoded);
  }
  const auto* field_webgpu = object.Find("webgpu");
  if (field_webgpu == nullptr) return base::unexpected(PersonaValidationError{path + "/webgpu", "A required property is absent"});
  if (field_webgpu != nullptr) {
    auto decoded = Decode155(*field_webgpu, path + "/webgpu");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.webgpu = std::move(*decoded);
  }
  return value;
}

base::Value Encode140(const PersonaGraphics& value) {
  base::DictValue object;
  object.Set("gpu", Encode141(value.gpu));
  object.Set("webgl", Encode149(value.webgl));
  object.Set("webgpu", Encode155(value.webgpu));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode185(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 44100.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode185(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode186(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 48000.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode187(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 88200.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode188(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 96000.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode189(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 176400.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode190(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 192000.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode184(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode185(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode186(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode187(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode188(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode189(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode190(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode184(const double& value) {
  return Encode185(value);
}

base::expected<double, PersonaValidationError> Decode192(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 1.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode192(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode193(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 2.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode194(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 4.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode195(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 6.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode196(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 8.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode191(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode192(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode193(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode194(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode195(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode196(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode191(const double& value) {
  return Encode192(value);
}

base::expected<double, PersonaValidationError> Decode197(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 32.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 16384.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode197(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode199(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 1000.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode199(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode200(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 1000.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode200(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode201(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 1000.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode201(const double& value) {
  return base::Value(value);
}

base::expected<PersonaAudioOutputLatencyMs, PersonaValidationError> Decode198(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "interactive" && entry.first != "balanced" && entry.first != "playback") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaAudioOutputLatencyMs value{};
  const auto* field_interactive = object.Find("interactive");
  if (field_interactive == nullptr) return base::unexpected(PersonaValidationError{path + "/interactive", "A required property is absent"});
  if (field_interactive != nullptr) {
    auto decoded = Decode199(*field_interactive, path + "/interactive");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.interactive = std::move(*decoded);
  }
  const auto* field_balanced = object.Find("balanced");
  if (field_balanced == nullptr) return base::unexpected(PersonaValidationError{path + "/balanced", "A required property is absent"});
  if (field_balanced != nullptr) {
    auto decoded = Decode200(*field_balanced, path + "/balanced");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.balanced = std::move(*decoded);
  }
  const auto* field_playback = object.Find("playback");
  if (field_playback == nullptr) return base::unexpected(PersonaValidationError{path + "/playback", "A required property is absent"});
  if (field_playback != nullptr) {
    auto decoded = Decode201(*field_playback, path + "/playback");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.playback = std::move(*decoded);
  }
  return value;
}

base::Value Encode198(const PersonaAudioOutputLatencyMs& value) {
  base::DictValue object;
  object.Set("interactive", Encode199(value.interactive));
  object.Set("balanced", Encode200(value.balanced));
  object.Set("playback", Encode201(value.playback));
  return base::Value(std::move(object));
}

base::expected<PersonaAudio, PersonaValidationError> Decode183(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "sampleRate" && entry.first != "maxChannelCount" && entry.first != "periodFrames" && entry.first != "outputLatencyMs") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaAudio value{};
  const auto* field_sample_rate = object.Find("sampleRate");
  if (field_sample_rate == nullptr) return base::unexpected(PersonaValidationError{path + "/sampleRate", "A required property is absent"});
  if (field_sample_rate != nullptr) {
    auto decoded = Decode184(*field_sample_rate, path + "/sampleRate");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.sample_rate = std::move(*decoded);
  }
  const auto* field_max_channel_count = object.Find("maxChannelCount");
  if (field_max_channel_count == nullptr) return base::unexpected(PersonaValidationError{path + "/maxChannelCount", "A required property is absent"});
  if (field_max_channel_count != nullptr) {
    auto decoded = Decode191(*field_max_channel_count, path + "/maxChannelCount");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_channel_count = std::move(*decoded);
  }
  const auto* field_period_frames = object.Find("periodFrames");
  if (field_period_frames == nullptr) return base::unexpected(PersonaValidationError{path + "/periodFrames", "A required property is absent"});
  if (field_period_frames != nullptr) {
    auto decoded = Decode197(*field_period_frames, path + "/periodFrames");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.period_frames = std::move(*decoded);
  }
  const auto* field_output_latency_ms = object.Find("outputLatencyMs");
  if (field_output_latency_ms == nullptr) return base::unexpected(PersonaValidationError{path + "/outputLatencyMs", "A required property is absent"});
  if (field_output_latency_ms != nullptr) {
    auto decoded = Decode198(*field_output_latency_ms, path + "/outputLatencyMs");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.output_latency_ms = std::move(*decoded);
  }
  return value;
}

base::Value Encode183(const PersonaAudio& value) {
  base::DictValue object;
  object.Set("sampleRate", Encode184(value.sample_rate));
  object.Set("maxChannelCount", Encode191(value.max_channel_count));
  object.Set("periodFrames", Encode197(value.period_frames));
  object.Set("outputLatencyMs", Encode198(value.output_latency_ms));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode205(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[!-~\\x{C0}-\\x{D6}\\x{D8}-\\x{F6}\\x{F8}-\\x{24F}](?:[ -~\\x{C0}-\\x{D6}\\x{D8}-\\x{F6}\\x{F8}-\\x{24F}]{0,126}[!-~\\x{C0}-\\x{D6}\\x{D8}-\\x{F6}\\x{F8}-\\x{24F}])?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 256 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode205(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode206(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[a-z]{2,3}(?:-[A-Z][a-z]{3})?-(?:[A-Z]{2}|[0-9]{3})$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 12 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode206(const std::string& value) {
  return base::Value(value);
}

base::expected<PersonaSpeechVoicesItem, PersonaValidationError> Decode204(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "name" && entry.first != "lang") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaSpeechVoicesItem value{};
  const auto* field_name = object.Find("name");
  if (field_name == nullptr) return base::unexpected(PersonaValidationError{path + "/name", "A required property is absent"});
  if (field_name != nullptr) {
    auto decoded = Decode205(*field_name, path + "/name");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.name = std::move(*decoded);
  }
  const auto* field_lang = object.Find("lang");
  if (field_lang == nullptr) return base::unexpected(PersonaValidationError{path + "/lang", "A required property is absent"});
  if (field_lang != nullptr) {
    auto decoded = Decode206(*field_lang, path + "/lang");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.lang = std::move(*decoded);
  }
  return value;
}

base::Value Encode204(const PersonaSpeechVoicesItem& value) {
  base::DictValue object;
  object.Set("name", Encode205(value.name));
  object.Set("lang", Encode206(value.lang));
  return base::Value(std::move(object));
}

base::expected<std::vector<PersonaSpeechVoicesItem>, PersonaValidationError> Decode203(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 64) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<PersonaSpeechVoicesItem> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode204(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  return value;
}

base::Value Encode203(const std::vector<PersonaSpeechVoicesItem>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode204(item));
  return base::Value(std::move(list));
}

base::expected<PersonaSpeech, PersonaValidationError> Decode202(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "voices") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaSpeech value{};
  const auto* field_voices = object.Find("voices");
  if (field_voices == nullptr) return base::unexpected(PersonaValidationError{path + "/voices", "A required property is absent"});
  if (field_voices != nullptr) {
    auto decoded = Decode203(*field_voices, path + "/voices");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.voices = std::move(*decoded);
  }
  return value;
}

base::Value Encode202(const PersonaSpeech& value) {
  base::DictValue object;
  object.Set("voices", Encode203(value.voices));
  return base::Value(std::move(object));
}

base::expected<bool, PersonaValidationError> Decode208(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode208(const bool& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode209(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode209(const bool& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode210(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode210(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaMediaDevices, PersonaValidationError> Decode207(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "audioInput" && entry.first != "videoInput" && entry.first != "audioOutput") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaMediaDevices value{};
  const auto* field_audio_input = object.Find("audioInput");
  if (field_audio_input == nullptr) return base::unexpected(PersonaValidationError{path + "/audioInput", "A required property is absent"});
  if (field_audio_input != nullptr) {
    auto decoded = Decode208(*field_audio_input, path + "/audioInput");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.audio_input = std::move(*decoded);
  }
  const auto* field_video_input = object.Find("videoInput");
  if (field_video_input == nullptr) return base::unexpected(PersonaValidationError{path + "/videoInput", "A required property is absent"});
  if (field_video_input != nullptr) {
    auto decoded = Decode209(*field_video_input, path + "/videoInput");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.video_input = std::move(*decoded);
  }
  const auto* field_audio_output = object.Find("audioOutput");
  if (field_audio_output == nullptr) return base::unexpected(PersonaValidationError{path + "/audioOutput", "A required property is absent"});
  if (field_audio_output != nullptr) {
    auto decoded = Decode210(*field_audio_output, path + "/audioOutput");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.audio_output = std::move(*decoded);
  }
  return value;
}

base::Value Encode207(const PersonaMediaDevices& value) {
  base::DictValue object;
  object.Set("audioInput", Encode208(value.audio_input));
  object.Set("videoInput", Encode209(value.video_input));
  object.Set("audioOutput", Encode210(value.audio_output));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode215(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("h264", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode215(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode216(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("vp9Profile0", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode217(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("vp9Profile2", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode218(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("av1Main", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode219(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("av1High", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode220(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("av1Professional", 15)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode221(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hevcMain", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode222(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hevcMain10", 10)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode223(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hevcRangeExtensions", 19)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode214(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode215(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode216(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode217(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode218(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode219(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode220(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode221(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode222(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode223(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode214(const std::string& value) {
  return Encode215(value);
}

base::expected<std::string, PersonaValidationError> Decode225(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("1920x1080", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode225(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode226(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("1920x1088", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode227(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("2560x1440", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode228(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("3840x2160", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode229(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("4096x2160", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode230(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("4096x2304", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode231(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("4096x4096", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode232(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("7680x4320", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode233(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("8192x4352", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode234(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("8192x8192", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode235(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("16384x16384", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode224(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode225(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode226(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode227(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode228(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode229(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode230(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode231(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode232(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode233(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode234(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode235(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode224(const std::string& value) {
  return Encode225(value);
}

base::expected<bool, PersonaValidationError> Decode236(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode236(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaMediaVideoDecodersItem, PersonaValidationError> Decode213(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "profile" && entry.first != "maxResolution" && entry.first != "portrait") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaMediaVideoDecodersItem value{};
  const auto* field_profile = object.Find("profile");
  if (field_profile == nullptr) return base::unexpected(PersonaValidationError{path + "/profile", "A required property is absent"});
  if (field_profile != nullptr) {
    auto decoded = Decode214(*field_profile, path + "/profile");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.profile = std::move(*decoded);
  }
  const auto* field_max_resolution = object.Find("maxResolution");
  if (field_max_resolution == nullptr) return base::unexpected(PersonaValidationError{path + "/maxResolution", "A required property is absent"});
  if (field_max_resolution != nullptr) {
    auto decoded = Decode224(*field_max_resolution, path + "/maxResolution");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_resolution = std::move(*decoded);
  }
  const auto* field_portrait = object.Find("portrait");
  if (field_portrait == nullptr) return base::unexpected(PersonaValidationError{path + "/portrait", "A required property is absent"});
  if (field_portrait != nullptr) {
    auto decoded = Decode236(*field_portrait, path + "/portrait");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.portrait = std::move(*decoded);
  }
  return value;
}

base::Value Encode213(const PersonaMediaVideoDecodersItem& value) {
  base::DictValue object;
  object.Set("profile", Encode214(value.profile));
  object.Set("maxResolution", Encode224(value.max_resolution));
  object.Set("portrait", Encode236(value.portrait));
  return base::Value(std::move(object));
}

base::expected<std::vector<PersonaMediaVideoDecodersItem>, PersonaValidationError> Decode212(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 9) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<PersonaMediaVideoDecodersItem> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode213(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  return value;
}

base::Value Encode212(const std::vector<PersonaMediaVideoDecodersItem>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode213(item));
  return base::Value(std::move(list));
}

base::expected<std::string, PersonaValidationError> Decode240(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("h264Baseline", 12)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode240(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode241(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("h264Main", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode242(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("h264High", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode243(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("vp8", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode244(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("vp9Profile0", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode245(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("av1Main", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode246(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hevcMain", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode239(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode240(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode241(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode242(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode243(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode244(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode245(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode246(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode239(const std::string& value) {
  return Encode240(value);
}

base::expected<double, PersonaValidationError> Decode247(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode247(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode248(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode248(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode249(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 960.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode249(const double& value) {
  return base::Value(value);
}

base::expected<PersonaMediaVideoEncodersItem, PersonaValidationError> Decode238(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "profile" && entry.first != "maxWidth" && entry.first != "maxHeight" && entry.first != "maxFramerate") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaMediaVideoEncodersItem value{};
  const auto* field_profile = object.Find("profile");
  if (field_profile == nullptr) return base::unexpected(PersonaValidationError{path + "/profile", "A required property is absent"});
  if (field_profile != nullptr) {
    auto decoded = Decode239(*field_profile, path + "/profile");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.profile = std::move(*decoded);
  }
  const auto* field_max_width = object.Find("maxWidth");
  if (field_max_width == nullptr) return base::unexpected(PersonaValidationError{path + "/maxWidth", "A required property is absent"});
  if (field_max_width != nullptr) {
    auto decoded = Decode247(*field_max_width, path + "/maxWidth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_width = std::move(*decoded);
  }
  const auto* field_max_height = object.Find("maxHeight");
  if (field_max_height == nullptr) return base::unexpected(PersonaValidationError{path + "/maxHeight", "A required property is absent"});
  if (field_max_height != nullptr) {
    auto decoded = Decode248(*field_max_height, path + "/maxHeight");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_height = std::move(*decoded);
  }
  const auto* field_max_framerate = object.Find("maxFramerate");
  if (field_max_framerate == nullptr) return base::unexpected(PersonaValidationError{path + "/maxFramerate", "A required property is absent"});
  if (field_max_framerate != nullptr) {
    auto decoded = Decode249(*field_max_framerate, path + "/maxFramerate");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_framerate = std::move(*decoded);
  }
  return value;
}

base::Value Encode238(const PersonaMediaVideoEncodersItem& value) {
  base::DictValue object;
  object.Set("profile", Encode239(value.profile));
  object.Set("maxWidth", Encode247(value.max_width));
  object.Set("maxHeight", Encode248(value.max_height));
  object.Set("maxFramerate", Encode249(value.max_framerate));
  return base::Value(std::move(object));
}

base::expected<std::vector<PersonaMediaVideoEncodersItem>, PersonaValidationError> Decode237(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 32) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<PersonaMediaVideoEncodersItem> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode238(list[index], path + "/" + base::NumberToString(index));
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.push_back(std::move(*decoded));
  }
  return value;
}

base::Value Encode237(const std::vector<PersonaMediaVideoEncodersItem>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode238(item));
  return base::Value(std::move(list));
}

base::expected<PersonaMedia, PersonaValidationError> Decode211(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "videoDecoders" && entry.first != "videoEncoders") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaMedia value{};
  const auto* field_video_decoders = object.Find("videoDecoders");
  if (field_video_decoders == nullptr) return base::unexpected(PersonaValidationError{path + "/videoDecoders", "A required property is absent"});
  if (field_video_decoders != nullptr) {
    auto decoded = Decode212(*field_video_decoders, path + "/videoDecoders");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.video_decoders = std::move(*decoded);
  }
  const auto* field_video_encoders = object.Find("videoEncoders");
  if (field_video_encoders == nullptr) return base::unexpected(PersonaValidationError{path + "/videoEncoders", "A required property is absent"});
  if (field_video_encoders != nullptr) {
    auto decoded = Decode237(*field_video_encoders, path + "/videoEncoders");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.video_encoders = std::move(*decoded);
  }
  return value;
}

base::Value Encode211(const PersonaMedia& value) {
  base::DictValue object;
  object.Set("videoDecoders", Encode212(value.video_decoders));
  object.Set("videoEncoders", Encode237(value.video_encoders));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode251(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 99.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode251(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode252(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 100.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode252(const double& value) {
  return base::Value(value);
}

base::expected<PersonaFieldTrials, PersonaValidationError> Decode250(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "unloadBucket" && entry.first != "unloadRolloutPercent") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaFieldTrials value{};
  const auto* field_unload_bucket = object.Find("unloadBucket");
  if (field_unload_bucket == nullptr) return base::unexpected(PersonaValidationError{path + "/unloadBucket", "A required property is absent"});
  if (field_unload_bucket != nullptr) {
    auto decoded = Decode251(*field_unload_bucket, path + "/unloadBucket");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.unload_bucket = std::move(*decoded);
  }
  const auto* field_unload_rollout_percent = object.Find("unloadRolloutPercent");
  if (field_unload_rollout_percent == nullptr) return base::unexpected(PersonaValidationError{path + "/unloadRolloutPercent", "A required property is absent"});
  if (field_unload_rollout_percent != nullptr) {
    auto decoded = Decode252(*field_unload_rollout_percent, path + "/unloadRolloutPercent");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.unload_rollout_percent = std::move(*decoded);
  }
  return value;
}

base::Value Encode250(const PersonaFieldTrials& value) {
  base::DictValue object;
  object.Set("unloadBucket", Encode251(value.unload_bucket));
  object.Set("unloadRolloutPercent", Encode252(value.unload_rollout_percent));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode255(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("wayland", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode255(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode256(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("x11", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode254(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode255(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode256(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode254(const std::string& value) {
  return Encode255(value);
}

base::expected<std::string, PersonaValidationError> Decode258(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("ubuntu-24.04", 12)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode258(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode259(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("ubuntu-26.04", 12)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode260(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("mint-22.3", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode261(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("debian-13-gnome", 15)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode262(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("fedora-44-workstation", 21)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode263(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("fedora-44-kde", 13)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode264(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arch-plasma", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode257(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode258(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode259(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode260(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode261(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode262(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode263(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode264(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode257(const std::string& value) {
  return Encode258(value);
}

base::expected<std::string, PersonaValidationError> Decode265(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[A-Za-z0-9](?:[A-Za-z0-9 ._&'+-]{0,62}[A-Za-z0-9.])?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 64 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode265(const std::string& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode267(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode267(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode268(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 512.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode268(const double& value) {
  return base::Value(value);
}

base::expected<PersonaLinuxDesktopFrame, PersonaValidationError> Decode266(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "width" && entry.first != "height") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaLinuxDesktopFrame value{};
  const auto* field_width = object.Find("width");
  if (field_width == nullptr) return base::unexpected(PersonaValidationError{path + "/width", "A required property is absent"});
  if (field_width != nullptr) {
    auto decoded = Decode267(*field_width, path + "/width");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.width = std::move(*decoded);
  }
  const auto* field_height = object.Find("height");
  if (field_height == nullptr) return base::unexpected(PersonaValidationError{path + "/height", "A required property is absent"});
  if (field_height != nullptr) {
    auto decoded = Decode268(*field_height, path + "/height");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.height = std::move(*decoded);
  }
  return value;
}

base::Value Encode266(const PersonaLinuxDesktopFrame& value) {
  base::DictValue object;
  object.Set("width", Encode267(value.width));
  object.Set("height", Encode268(value.height));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode270(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode270(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode271(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode271(const double& value) {
  return base::Value(value);
}

base::expected<PersonaLinuxDesktopWaylandWorkArea, PersonaValidationError> Decode269(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "width" && entry.first != "height") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaLinuxDesktopWaylandWorkArea value{};
  const auto* field_width = object.Find("width");
  if (field_width == nullptr) return base::unexpected(PersonaValidationError{path + "/width", "A required property is absent"});
  if (field_width != nullptr) {
    auto decoded = Decode270(*field_width, path + "/width");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.width = std::move(*decoded);
  }
  const auto* field_height = object.Find("height");
  if (field_height == nullptr) return base::unexpected(PersonaValidationError{path + "/height", "A required property is absent"});
  if (field_height != nullptr) {
    auto decoded = Decode271(*field_height, path + "/height");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.height = std::move(*decoded);
  }
  return value;
}

base::Value Encode269(const PersonaLinuxDesktopWaylandWorkArea& value) {
  base::DictValue object;
  object.Set("width", Encode270(value.width));
  object.Set("height", Encode271(value.height));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode273(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^#[0-9a-f]{6}$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 7 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode273(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode274(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^#[0-9a-f]{6}$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 7 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded expression"});
  return value;
}

base::Value Encode274(const std::string& value) {
  return base::Value(value);
}

base::expected<PersonaLinuxDesktopSelection, PersonaValidationError> Decode272(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "background" && entry.first != "foreground") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaLinuxDesktopSelection value{};
  const auto* field_background = object.Find("background");
  if (field_background == nullptr) return base::unexpected(PersonaValidationError{path + "/background", "A required property is absent"});
  if (field_background != nullptr) {
    auto decoded = Decode273(*field_background, path + "/background");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.background = std::move(*decoded);
  }
  const auto* field_foreground = object.Find("foreground");
  if (field_foreground == nullptr) return base::unexpected(PersonaValidationError{path + "/foreground", "A required property is absent"});
  if (field_foreground != nullptr) {
    auto decoded = Decode274(*field_foreground, path + "/foreground");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.foreground = std::move(*decoded);
  }
  return value;
}

base::Value Encode272(const PersonaLinuxDesktopSelection& value) {
  base::DictValue object;
  object.Set("background", Encode273(value.background));
  object.Set("foreground", Encode274(value.foreground));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode275(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("us", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode275(const std::string& value) {
  return base::Value(value);
}

base::expected<PersonaLinuxDesktop, PersonaValidationError> Decode253(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "displayServer" && entry.first != "fontSet" && entry.first != "systemUiFamily" && entry.first != "frame" && entry.first != "waylandWorkArea" && entry.first != "selection" && entry.first != "keyboardLayout") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaLinuxDesktop value{};
  const auto* field_display_server = object.Find("displayServer");
  if (field_display_server == nullptr) return base::unexpected(PersonaValidationError{path + "/displayServer", "A required property is absent"});
  if (field_display_server != nullptr) {
    auto decoded = Decode254(*field_display_server, path + "/displayServer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.display_server = std::move(*decoded);
  }
  const auto* field_font_set = object.Find("fontSet");
  if (field_font_set == nullptr) return base::unexpected(PersonaValidationError{path + "/fontSet", "A required property is absent"});
  if (field_font_set != nullptr) {
    auto decoded = Decode257(*field_font_set, path + "/fontSet");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.font_set = std::move(*decoded);
  }
  const auto* field_system_ui_family = object.Find("systemUiFamily");
  if (field_system_ui_family == nullptr) return base::unexpected(PersonaValidationError{path + "/systemUiFamily", "A required property is absent"});
  if (field_system_ui_family != nullptr) {
    auto decoded = Decode265(*field_system_ui_family, path + "/systemUiFamily");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.system_ui_family = std::move(*decoded);
  }
  const auto* field_frame = object.Find("frame");
  if (field_frame == nullptr) return base::unexpected(PersonaValidationError{path + "/frame", "A required property is absent"});
  if (field_frame != nullptr) {
    auto decoded = Decode266(*field_frame, path + "/frame");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.frame = std::move(*decoded);
  }
  const auto* field_wayland_work_area = object.Find("waylandWorkArea");
  if (field_wayland_work_area != nullptr) {
    auto decoded = Decode269(*field_wayland_work_area, path + "/waylandWorkArea");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.wayland_work_area = std::move(*decoded);
  }
  const auto* field_selection = object.Find("selection");
  if (field_selection == nullptr) return base::unexpected(PersonaValidationError{path + "/selection", "A required property is absent"});
  if (field_selection != nullptr) {
    auto decoded = Decode272(*field_selection, path + "/selection");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.selection = std::move(*decoded);
  }
  const auto* field_keyboard_layout = object.Find("keyboardLayout");
  if (field_keyboard_layout == nullptr) return base::unexpected(PersonaValidationError{path + "/keyboardLayout", "A required property is absent"});
  if (field_keyboard_layout != nullptr) {
    auto decoded = Decode275(*field_keyboard_layout, path + "/keyboardLayout");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.keyboard_layout = std::move(*decoded);
  }
  return value;
}

base::Value Encode253(const PersonaLinuxDesktop& value) {
  base::DictValue object;
  object.Set("displayServer", Encode254(value.display_server));
  object.Set("fontSet", Encode257(value.font_set));
  object.Set("systemUiFamily", Encode265(value.system_ui_family));
  object.Set("frame", Encode266(value.frame));
  if (value.wayland_work_area.has_value()) object.Set("waylandWorkArea", Encode269(*value.wayland_work_area));
  object.Set("selection", Encode272(value.selection));
  object.Set("keyboardLayout", Encode275(value.keyboard_layout));
  return base::Value(std::move(object));
}

base::expected<Persona, PersonaValidationError> Decode0(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "schemaVersion" && entry.first != "id" && entry.first != "browserVersion" && entry.first != "operatingSystem" && entry.first != "hardware" && entry.first != "display" && entry.first != "input" && entry.first != "window" && entry.first != "preferences" && entry.first != "fonts" && entry.first != "graphics" && entry.first != "audio" && entry.first != "speech" && entry.first != "mediaDevices" && entry.first != "media" && entry.first != "fieldTrials" && entry.first != "linuxDesktop") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  Persona value{};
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
    auto decoded = Decode58(*field_display, path + "/display");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.display = std::move(*decoded);
  }
  const auto* field_input = object.Find("input");
  if (field_input == nullptr) return base::unexpected(PersonaValidationError{path + "/input", "A required property is absent"});
  if (field_input != nullptr) {
    auto decoded = Decode83(*field_input, path + "/input");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.input = std::move(*decoded);
  }
  const auto* field_window = object.Find("window");
  if (field_window == nullptr) return base::unexpected(PersonaValidationError{path + "/window", "A required property is absent"});
  if (field_window != nullptr) {
    auto decoded = Decode94(*field_window, path + "/window");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.window = std::move(*decoded);
  }
  const auto* field_preferences = object.Find("preferences");
  if (field_preferences == nullptr) return base::unexpected(PersonaValidationError{path + "/preferences", "A required property is absent"});
  if (field_preferences != nullptr) {
    auto decoded = Decode105(*field_preferences, path + "/preferences");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.preferences = std::move(*decoded);
  }
  const auto* field_fonts = object.Find("fonts");
  if (field_fonts == nullptr) return base::unexpected(PersonaValidationError{path + "/fonts", "A required property is absent"});
  if (field_fonts != nullptr) {
    auto decoded = Decode111(*field_fonts, path + "/fonts");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.fonts = std::move(*decoded);
  }
  const auto* field_graphics = object.Find("graphics");
  if (field_graphics == nullptr) return base::unexpected(PersonaValidationError{path + "/graphics", "A required property is absent"});
  if (field_graphics != nullptr) {
    auto decoded = Decode140(*field_graphics, path + "/graphics");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.graphics = std::move(*decoded);
  }
  const auto* field_audio = object.Find("audio");
  if (field_audio == nullptr) return base::unexpected(PersonaValidationError{path + "/audio", "A required property is absent"});
  if (field_audio != nullptr) {
    auto decoded = Decode183(*field_audio, path + "/audio");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.audio = std::move(*decoded);
  }
  const auto* field_speech = object.Find("speech");
  if (field_speech == nullptr) return base::unexpected(PersonaValidationError{path + "/speech", "A required property is absent"});
  if (field_speech != nullptr) {
    auto decoded = Decode202(*field_speech, path + "/speech");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.speech = std::move(*decoded);
  }
  const auto* field_media_devices = object.Find("mediaDevices");
  if (field_media_devices == nullptr) return base::unexpected(PersonaValidationError{path + "/mediaDevices", "A required property is absent"});
  if (field_media_devices != nullptr) {
    auto decoded = Decode207(*field_media_devices, path + "/mediaDevices");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.media_devices = std::move(*decoded);
  }
  const auto* field_media = object.Find("media");
  if (field_media == nullptr) return base::unexpected(PersonaValidationError{path + "/media", "A required property is absent"});
  if (field_media != nullptr) {
    auto decoded = Decode211(*field_media, path + "/media");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.media = std::move(*decoded);
  }
  const auto* field_field_trials = object.Find("fieldTrials");
  if (field_field_trials == nullptr) return base::unexpected(PersonaValidationError{path + "/fieldTrials", "A required property is absent"});
  if (field_field_trials != nullptr) {
    auto decoded = Decode250(*field_field_trials, path + "/fieldTrials");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.field_trials = std::move(*decoded);
  }
  const auto* field_linux_desktop = object.Find("linuxDesktop");
  if (field_linux_desktop != nullptr) {
    auto decoded = Decode253(*field_linux_desktop, path + "/linuxDesktop");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.linux_desktop = std::move(*decoded);
  }
  return value;
}

base::Value Encode0(const Persona& value) {
  base::DictValue object;
  object.Set("schemaVersion", Encode1(value.schema_version));
  object.Set("id", Encode2(value.id));
  object.Set("browserVersion", Encode3(value.browser_version));
  object.Set("operatingSystem", Encode4(value.operating_system));
  object.Set("hardware", Encode39(value.hardware));
  object.Set("display", Encode58(value.display));
  object.Set("input", Encode83(value.input));
  object.Set("window", Encode94(value.window));
  object.Set("preferences", Encode105(value.preferences));
  object.Set("fonts", Encode111(value.fonts));
  object.Set("graphics", Encode140(value.graphics));
  object.Set("audio", Encode183(value.audio));
  object.Set("speech", Encode202(value.speech));
  object.Set("mediaDevices", Encode207(value.media_devices));
  object.Set("media", Encode211(value.media));
  object.Set("fieldTrials", Encode250(value.field_trials));
  if (value.linux_desktop.has_value()) object.Set("linuxDesktop", Encode253(*value.linux_desktop));
  return base::Value(std::move(object));
}

}  // namespace
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input) { return Decode0(input, "$"); }
base::Value EncodePersona(const Persona& value) { return Encode0(value); }
std::string_view PersonaSchemaIdentity() { return "b9ad5952e7aa3de6830c520021695e22fe200fdde34505955d01a9cbc507bd55"; }
}  // namespace xrio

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
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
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
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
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
  if (value.size() > 17 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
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

base::expected<PersonaHardware, PersonaValidationError> Decode39(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "concurrency" && entry.first != "deviceMemory" && entry.first != "cpuPerformance") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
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
  return value;
}

base::Value Encode39(const PersonaHardware& value) {
  base::DictValue object;
  object.Set("concurrency", Encode40(value.concurrency));
  object.Set("deviceMemory", Encode41(value.device_memory));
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

base::expected<double, PersonaValidationError> Decode62(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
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

base::expected<double, PersonaValidationError> Decode65(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode65(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode66(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode67(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode64(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode65(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode66(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode67(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode64(const double& value) {
  return Encode65(value);
}

base::expected<double, PersonaValidationError> Decode69(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 24.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::Value Encode69(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode70(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 30.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode71(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value != 32.0) return base::unexpected(PersonaValidationError{path, "Expected the declared numeric value"});
  return value;
}

base::expected<double, PersonaValidationError> Decode68(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode69(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode70(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode71(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode68(const double& value) {
  return Encode69(value);
}

base::expected<double, PersonaValidationError> Decode72(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 0.25) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 8.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode72(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode73(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 2.25) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode73(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode75(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("srgb", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode75(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode76(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("p3", 2)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode77(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("rec2020", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode74(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode75(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode76(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode77(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode74(const std::string& value) {
  return Encode75(value);
}

base::expected<bool, PersonaValidationError> Decode78(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode78(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaDisplay, PersonaValidationError> Decode57(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "width" && entry.first != "height" && entry.first != "availableWidth" && entry.first != "availableHeight" && entry.first != "availableLeft" && entry.first != "availableTop" && entry.first != "colorDepth" && entry.first != "pixelDepth" && entry.first != "devicePixelRatio" && entry.first != "textScale" && entry.first != "colorGamut" && entry.first != "highDynamicRange") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaDisplay value{};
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
  const auto* field_available_left = object.Find("availableLeft");
  if (field_available_left == nullptr) return base::unexpected(PersonaValidationError{path + "/availableLeft", "A required property is absent"});
  if (field_available_left != nullptr) {
    auto decoded = Decode62(*field_available_left, path + "/availableLeft");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_left = std::move(*decoded);
  }
  const auto* field_available_top = object.Find("availableTop");
  if (field_available_top == nullptr) return base::unexpected(PersonaValidationError{path + "/availableTop", "A required property is absent"});
  if (field_available_top != nullptr) {
    auto decoded = Decode63(*field_available_top, path + "/availableTop");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.available_top = std::move(*decoded);
  }
  const auto* field_color_depth = object.Find("colorDepth");
  if (field_color_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/colorDepth", "A required property is absent"});
  if (field_color_depth != nullptr) {
    auto decoded = Decode64(*field_color_depth, path + "/colorDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_depth = std::move(*decoded);
  }
  const auto* field_pixel_depth = object.Find("pixelDepth");
  if (field_pixel_depth == nullptr) return base::unexpected(PersonaValidationError{path + "/pixelDepth", "A required property is absent"});
  if (field_pixel_depth != nullptr) {
    auto decoded = Decode68(*field_pixel_depth, path + "/pixelDepth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pixel_depth = std::move(*decoded);
  }
  const auto* field_device_pixel_ratio = object.Find("devicePixelRatio");
  if (field_device_pixel_ratio == nullptr) return base::unexpected(PersonaValidationError{path + "/devicePixelRatio", "A required property is absent"});
  if (field_device_pixel_ratio != nullptr) {
    auto decoded = Decode72(*field_device_pixel_ratio, path + "/devicePixelRatio");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.device_pixel_ratio = std::move(*decoded);
  }
  const auto* field_text_scale = object.Find("textScale");
  if (field_text_scale != nullptr) {
    auto decoded = Decode73(*field_text_scale, path + "/textScale");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.text_scale = std::move(*decoded);
  }
  const auto* field_color_gamut = object.Find("colorGamut");
  if (field_color_gamut == nullptr) return base::unexpected(PersonaValidationError{path + "/colorGamut", "A required property is absent"});
  if (field_color_gamut != nullptr) {
    auto decoded = Decode74(*field_color_gamut, path + "/colorGamut");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_gamut = std::move(*decoded);
  }
  const auto* field_high_dynamic_range = object.Find("highDynamicRange");
  if (field_high_dynamic_range == nullptr) return base::unexpected(PersonaValidationError{path + "/highDynamicRange", "A required property is absent"});
  if (field_high_dynamic_range != nullptr) {
    auto decoded = Decode78(*field_high_dynamic_range, path + "/highDynamicRange");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.high_dynamic_range = std::move(*decoded);
  }
  if (!(value.available_width <= value.width)) return base::unexpected(PersonaValidationError{path, "Required relation availableWidth atMost width does not hold"});
  if (!(value.available_height <= value.height)) return base::unexpected(PersonaValidationError{path, "Required relation availableHeight atMost height does not hold"});
  if (!(value.pixel_depth == value.color_depth)) return base::unexpected(PersonaValidationError{path, "Required relation pixelDepth equal colorDepth does not hold"});
  return value;
}

base::Value Encode57(const PersonaDisplay& value) {
  base::DictValue object;
  object.Set("width", Encode58(value.width));
  object.Set("height", Encode59(value.height));
  object.Set("availableWidth", Encode60(value.available_width));
  object.Set("availableHeight", Encode61(value.available_height));
  object.Set("availableLeft", Encode62(value.available_left));
  object.Set("availableTop", Encode63(value.available_top));
  object.Set("colorDepth", Encode64(value.color_depth));
  object.Set("pixelDepth", Encode68(value.pixel_depth));
  object.Set("devicePixelRatio", Encode72(value.device_pixel_ratio));
  if (value.text_scale.has_value()) object.Set("textScale", Encode73(*value.text_scale));
  object.Set("colorGamut", Encode74(value.color_gamut));
  object.Set("highDynamicRange", Encode78(value.high_dynamic_range));
  return base::Value(std::move(object));
}

base::expected<double, PersonaValidationError> Decode81(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 0.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 256.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode81(const double& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode82(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("none", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode82(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode83(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  if (input.GetBool() != false) return base::unexpected(PersonaValidationError{path, "Expected the declared boolean value"});
  return input.GetBool();
}

base::Value Encode83(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaInput, PersonaValidationError> Decode80(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "maxTouchPoints" && entry.first != "pointer" && entry.first != "hover") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaInput value{};
  const auto* field_max_touch_points = object.Find("maxTouchPoints");
  if (field_max_touch_points == nullptr) return base::unexpected(PersonaValidationError{path + "/maxTouchPoints", "A required property is absent"});
  if (field_max_touch_points != nullptr) {
    auto decoded = Decode81(*field_max_touch_points, path + "/maxTouchPoints");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.max_touch_points = std::move(*decoded);
  }
  const auto* field_pointer = object.Find("pointer");
  if (field_pointer == nullptr) return base::unexpected(PersonaValidationError{path + "/pointer", "A required property is absent"});
  if (field_pointer != nullptr) {
    auto decoded = Decode82(*field_pointer, path + "/pointer");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.pointer = std::move(*decoded);
  }
  const auto* field_hover = object.Find("hover");
  if (field_hover == nullptr) return base::unexpected(PersonaValidationError{path + "/hover", "A required property is absent"});
  if (field_hover != nullptr) {
    auto decoded = Decode83(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::Value Encode80(const PersonaInput& value) {
  base::DictValue object;
  object.Set("maxTouchPoints", Encode81(value.max_touch_points));
  object.Set("pointer", Encode82(value.pointer));
  object.Set("hover", Encode83(value.hover));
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

base::expected<std::string, PersonaValidationError> Decode87(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("coarse", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode88(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("fine", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode86(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode87(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode88(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::expected<bool, PersonaValidationError> Decode89(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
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
    auto decoded = Decode89(*field_hover, path + "/hover");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.hover = std::move(*decoded);
  }
  return value;
}

base::expected<PersonaInput, PersonaValidationError> Decode79(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode80(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode84(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode79(const PersonaInput& value) {
  return Encode80(value);
}

base::expected<std::string, PersonaValidationError> Decode92(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("maximized", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode92(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode93(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode93(const bool& value) {
  return base::Value(value);
}

base::expected<PersonaWindowMaximized, PersonaValidationError> Decode91(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "state" && entry.first != "bookmarksBar") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaWindowMaximized value{};
  const auto* field_state = object.Find("state");
  if (field_state == nullptr) return base::unexpected(PersonaValidationError{path + "/state", "A required property is absent"});
  if (field_state != nullptr) {
    auto decoded = Decode92(*field_state, path + "/state");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.state = std::move(*decoded);
  }
  const auto* field_bookmarks_bar = object.Find("bookmarksBar");
  if (field_bookmarks_bar == nullptr) return base::unexpected(PersonaValidationError{path + "/bookmarksBar", "A required property is absent"});
  if (field_bookmarks_bar != nullptr) {
    auto decoded = Decode93(*field_bookmarks_bar, path + "/bookmarksBar");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bookmarks_bar = std::move(*decoded);
  }
  return value;
}

base::Value Encode91(const PersonaWindowMaximized& value) {
  base::DictValue object;
  object.Set("state", Encode92(value.state));
  object.Set("bookmarksBar", Encode93(value.bookmarks_bar));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode95(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("normal", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode95(const std::string& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode96(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode96(const bool& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode97(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < -32768.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode97(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode98(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < -32768.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32767.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode98(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode99(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode99(const double& value) {
  return base::Value(value);
}

base::expected<double, PersonaValidationError> Decode100(const base::Value& input, const std::string& path) {
  if (!input.is_int() && !input.is_double()) return base::unexpected(PersonaValidationError{path, "Expected a number"});
  const double value = input.GetDouble();
  if (!std::isfinite(value)) return base::unexpected(PersonaValidationError{path, "Expected a finite number"});
  if (std::floor(value) != value) return base::unexpected(PersonaValidationError{path, "Expected an integer"});
  if (value < 1.0) return base::unexpected(PersonaValidationError{path, "The number is below its minimum"});
  if (value > 32768.0) return base::unexpected(PersonaValidationError{path, "The number exceeds its maximum"});
  return value;
}

base::Value Encode100(const double& value) {
  return base::Value(value);
}

base::expected<PersonaWindowNormal, PersonaValidationError> Decode94(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "state" && entry.first != "bookmarksBar" && entry.first != "screenX" && entry.first != "screenY" && entry.first != "outerWidth" && entry.first != "outerHeight") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaWindowNormal value{};
  const auto* field_state = object.Find("state");
  if (field_state == nullptr) return base::unexpected(PersonaValidationError{path + "/state", "A required property is absent"});
  if (field_state != nullptr) {
    auto decoded = Decode95(*field_state, path + "/state");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.state = std::move(*decoded);
  }
  const auto* field_bookmarks_bar = object.Find("bookmarksBar");
  if (field_bookmarks_bar == nullptr) return base::unexpected(PersonaValidationError{path + "/bookmarksBar", "A required property is absent"});
  if (field_bookmarks_bar != nullptr) {
    auto decoded = Decode96(*field_bookmarks_bar, path + "/bookmarksBar");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.bookmarks_bar = std::move(*decoded);
  }
  const auto* field_screen_x = object.Find("screenX");
  if (field_screen_x == nullptr) return base::unexpected(PersonaValidationError{path + "/screenX", "A required property is absent"});
  if (field_screen_x != nullptr) {
    auto decoded = Decode97(*field_screen_x, path + "/screenX");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.screen_x = std::move(*decoded);
  }
  const auto* field_screen_y = object.Find("screenY");
  if (field_screen_y == nullptr) return base::unexpected(PersonaValidationError{path + "/screenY", "A required property is absent"});
  if (field_screen_y != nullptr) {
    auto decoded = Decode98(*field_screen_y, path + "/screenY");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.screen_y = std::move(*decoded);
  }
  const auto* field_outer_width = object.Find("outerWidth");
  if (field_outer_width == nullptr) return base::unexpected(PersonaValidationError{path + "/outerWidth", "A required property is absent"});
  if (field_outer_width != nullptr) {
    auto decoded = Decode99(*field_outer_width, path + "/outerWidth");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.outer_width = std::move(*decoded);
  }
  const auto* field_outer_height = object.Find("outerHeight");
  if (field_outer_height == nullptr) return base::unexpected(PersonaValidationError{path + "/outerHeight", "A required property is absent"});
  if (field_outer_height != nullptr) {
    auto decoded = Decode100(*field_outer_height, path + "/outerHeight");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.outer_height = std::move(*decoded);
  }
  return value;
}

base::Value Encode94(const PersonaWindowNormal& value) {
  base::DictValue object;
  object.Set("state", Encode95(value.state));
  object.Set("bookmarksBar", Encode96(value.bookmarks_bar));
  object.Set("screenX", Encode97(value.screen_x));
  object.Set("screenY", Encode98(value.screen_y));
  object.Set("outerWidth", Encode99(value.outer_width));
  object.Set("outerHeight", Encode100(value.outer_height));
  return base::Value(std::move(object));
}

base::expected<PersonaWindow, PersonaValidationError> Decode90(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode91(input, path); decoded.has_value()) {
    return PersonaWindow{std::in_place_index<0>, std::move(*decoded)};
  }
  if (auto decoded = Decode94(input, path); decoded.has_value()) {
    return PersonaWindow{std::in_place_index<1>, std::move(*decoded)};
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode90(const PersonaWindow& value) {
  return std::visit([](const auto& selected) -> base::Value {
    if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, PersonaWindowMaximized>) return Encode91(selected);
    else if constexpr (std::is_same_v<std::decay_t<decltype(selected)>, PersonaWindowNormal>) return Encode94(selected);
  }, value);
}

base::expected<std::string, PersonaValidationError> Decode103(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("light", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode103(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode104(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("dark", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode102(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode103(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode104(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode102(const std::string& value) {
  return Encode103(value);
}

base::expected<bool, PersonaValidationError> Decode105(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode105(const bool& value) {
  return base::Value(value);
}

base::expected<bool, PersonaValidationError> Decode106(const base::Value& input, const std::string& path) {
  if (!input.is_bool()) return base::unexpected(PersonaValidationError{path, "Expected a boolean"});
  return input.GetBool();
}

base::Value Encode106(const bool& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode107(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^#[0-9a-f]{6}$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 7 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode107(const std::string& value) {
  return base::Value(value);
}

base::expected<PersonaPreferences, PersonaValidationError> Decode101(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "colorScheme" && entry.first != "reducedMotion" && entry.first != "reducedTransparency" && entry.first != "accentColor") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaPreferences value{};
  const auto* field_color_scheme = object.Find("colorScheme");
  if (field_color_scheme == nullptr) return base::unexpected(PersonaValidationError{path + "/colorScheme", "A required property is absent"});
  if (field_color_scheme != nullptr) {
    auto decoded = Decode102(*field_color_scheme, path + "/colorScheme");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.color_scheme = std::move(*decoded);
  }
  const auto* field_reduced_motion = object.Find("reducedMotion");
  if (field_reduced_motion == nullptr) return base::unexpected(PersonaValidationError{path + "/reducedMotion", "A required property is absent"});
  if (field_reduced_motion != nullptr) {
    auto decoded = Decode105(*field_reduced_motion, path + "/reducedMotion");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.reduced_motion = std::move(*decoded);
  }
  const auto* field_reduced_transparency = object.Find("reducedTransparency");
  if (field_reduced_transparency == nullptr) return base::unexpected(PersonaValidationError{path + "/reducedTransparency", "A required property is absent"});
  if (field_reduced_transparency != nullptr) {
    auto decoded = Decode106(*field_reduced_transparency, path + "/reducedTransparency");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.reduced_transparency = std::move(*decoded);
  }
  const auto* field_accent_color = object.Find("accentColor");
  if (field_accent_color == nullptr) return base::unexpected(PersonaValidationError{path + "/accentColor", "A required property is absent"});
  if (field_accent_color != nullptr) {
    auto decoded = Decode107(*field_accent_color, path + "/accentColor");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.accent_color = std::move(*decoded);
  }
  return value;
}

base::Value Encode101(const PersonaPreferences& value) {
  base::DictValue object;
  object.Set("colorScheme", Encode102(value.color_scheme));
  object.Set("reducedMotion", Encode105(value.reduced_motion));
  object.Set("reducedTransparency", Encode106(value.reduced_transparency));
  object.Set("accentColor", Encode107(value.accent_color));
  return base::Value(std::move(object));
}

base::expected<std::string, PersonaValidationError> Decode111(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("arabic", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::Value Encode111(const std::string& value) {
  return base::Value(value);
}

base::expected<std::string, PersonaValidationError> Decode112(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("bangla", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode113(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("canadianAboriginal", 18)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode114(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("cherokee", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode115(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("chineseSimplified", 17)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode116(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("chineseTraditional", 18)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode117(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("devanagari", 10)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode118(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("ethiopic", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode119(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("gujarati", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode120(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("gurmukhi", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode121(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("hebrew", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode122(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("japanese", 8)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode123(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("kannada", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode124(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("khmer", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode125(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("korean", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode126(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("lao", 3)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode127(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("malayalam", 9)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode128(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("odia", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode129(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("panEuropean", 11)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode130(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("sinhala", 7)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode131(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("syriac", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode132(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("tamil", 5)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode133(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("telugu", 6)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode134(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  if (value != std::string_view("thai", 4)) return base::unexpected(PersonaValidationError{path, "Expected the declared string value"});
  return value;
}

base::expected<std::string, PersonaValidationError> Decode110(const base::Value& input, const std::string& path) {
  if (auto decoded = Decode111(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode112(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
  if (auto decoded = Decode113(input, path); decoded.has_value()) {
    return std::move(*decoded);
  }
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
  return base::unexpected(PersonaValidationError{path, "The value fits no supported branch"});
}

base::Value Encode110(const std::string& value) {
  return Encode111(value);
}

base::expected<std::vector<std::string>, PersonaValidationError> Decode109(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 24) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<std::string> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode110(list[index], path + "/" + base::NumberToString(index));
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

base::Value Encode109(const std::vector<std::string>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode110(item));
  return base::Value(std::move(list));
}

base::expected<std::string, PersonaValidationError> Decode136(const base::Value& input, const std::string& path) {
  if (!input.is_string()) return base::unexpected(PersonaValidationError{path, "Expected a string"});
  const auto& value = input.GetString();
  static const base::NoDestructor<re2::RE2> pattern0("^[A-Za-z0-9](?:[A-Za-z0-9 ._&'+-]{0,62}[A-Za-z0-9.])?$", PatternOptions());
  if (!pattern0->ok()) return base::unexpected(PersonaValidationError{path, "The generated pattern is unavailable"});
  if (value.size() > 64 || !re2::RE2::FullMatch(value, *pattern0)) return base::unexpected(PersonaValidationError{path, "The string does not match its bounded ASCII expression"});
  return value;
}

base::Value Encode136(const std::string& value) {
  return base::Value(value);
}

base::expected<std::vector<std::string>, PersonaValidationError> Decode135(const base::Value& input, const std::string& path) {
  if (!input.is_list()) return base::unexpected(PersonaValidationError{path, "Expected a list"});
  const auto& list = input.GetList();
  if (list.size() < 0 || list.size() > 256) return base::unexpected(PersonaValidationError{path, "The list has too few or too many items"});
  std::vector<std::string> value;
  value.reserve(list.size());
  for (std::size_t index = 0; index < list.size(); ++index) {
    auto decoded = Decode136(list[index], path + "/" + base::NumberToString(index));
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

base::Value Encode135(const std::vector<std::string>& value) {
  base::ListValue list;
  for (const auto& item : value) list.Append(Encode136(item));
  return base::Value(std::move(list));
}

base::expected<PersonaFonts, PersonaValidationError> Decode108(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "packs" && entry.first != "extraFamilies") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
  }
  PersonaFonts value{};
  const auto* field_packs = object.Find("packs");
  if (field_packs == nullptr) return base::unexpected(PersonaValidationError{path + "/packs", "A required property is absent"});
  if (field_packs != nullptr) {
    auto decoded = Decode109(*field_packs, path + "/packs");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.packs = std::move(*decoded);
  }
  const auto* field_extra_families = object.Find("extraFamilies");
  if (field_extra_families == nullptr) return base::unexpected(PersonaValidationError{path + "/extraFamilies", "A required property is absent"});
  if (field_extra_families != nullptr) {
    auto decoded = Decode135(*field_extra_families, path + "/extraFamilies");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.extra_families = std::move(*decoded);
  }
  return value;
}

base::Value Encode108(const PersonaFonts& value) {
  base::DictValue object;
  object.Set("packs", Encode109(value.packs));
  object.Set("extraFamilies", Encode135(value.extra_families));
  return base::Value(std::move(object));
}

base::expected<Persona, PersonaValidationError> Decode0(const base::Value& input, const std::string& path) {
  if (!input.is_dict()) return base::unexpected(PersonaValidationError{path, "Expected a closed object"});
  const auto& object = input.GetDict();
  for (const auto entry : object) {
    if (entry.first != "schemaVersion" && entry.first != "id" && entry.first != "browserVersion" && entry.first != "operatingSystem" && entry.first != "hardware" && entry.first != "display" && entry.first != "input" && entry.first != "window" && entry.first != "preferences" && entry.first != "fonts") return base::unexpected(PersonaValidationError{path, "An undeclared property is present"});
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
    auto decoded = Decode57(*field_display, path + "/display");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.display = std::move(*decoded);
  }
  const auto* field_input = object.Find("input");
  if (field_input == nullptr) return base::unexpected(PersonaValidationError{path + "/input", "A required property is absent"});
  if (field_input != nullptr) {
    auto decoded = Decode79(*field_input, path + "/input");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.input = std::move(*decoded);
  }
  const auto* field_window = object.Find("window");
  if (field_window == nullptr) return base::unexpected(PersonaValidationError{path + "/window", "A required property is absent"});
  if (field_window != nullptr) {
    auto decoded = Decode90(*field_window, path + "/window");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.window = std::move(*decoded);
  }
  const auto* field_preferences = object.Find("preferences");
  if (field_preferences == nullptr) return base::unexpected(PersonaValidationError{path + "/preferences", "A required property is absent"});
  if (field_preferences != nullptr) {
    auto decoded = Decode101(*field_preferences, path + "/preferences");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.preferences = std::move(*decoded);
  }
  const auto* field_fonts = object.Find("fonts");
  if (field_fonts == nullptr) return base::unexpected(PersonaValidationError{path + "/fonts", "A required property is absent"});
  if (field_fonts != nullptr) {
    auto decoded = Decode108(*field_fonts, path + "/fonts");
    if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));
    value.fonts = std::move(*decoded);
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
  object.Set("display", Encode57(value.display));
  object.Set("input", Encode79(value.input));
  object.Set("window", Encode90(value.window));
  object.Set("preferences", Encode101(value.preferences));
  object.Set("fonts", Encode108(value.fonts));
  return base::Value(std::move(object));
}

}  // namespace
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input) { return Decode0(input, "$"); }
base::Value EncodePersona(const Persona& value) { return Encode0(value); }
std::string_view PersonaSchemaIdentity() { return "c588d28565771bae500141b8b2a373faf08a89ca0cd3f2d436cfcdac5cfba200"; }
}  // namespace xrio

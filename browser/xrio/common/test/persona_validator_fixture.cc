// SPDX-License-Identifier: AGPL-3.0-only
// A local JSON-lines fixture for the real generated codec and pinned RE2.
#include <iostream>
#include <string>

#include "base/command_line.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/values.h"
#include "components/version_info/version_info.h"
#include "third_party/re2/src/re2/re2.h"
#include "xrio/common/persona.h"

namespace {

base::DictValue Validate(const base::Value& input, bool pattern_mode) {
  base::DictValue response;
  response.Set("schemaIdentity", std::string(xrio::PersonaSchemaIdentity()));
  response.Set("runtimeVersion", version_info::GetVersionNumber());
  if (pattern_mode) {
    if (!input.is_dict() || input.GetDict().size() != 2) {
      response.Set("error", "Expected exactly pattern and value");
      return response;
    }
    const auto* pattern = input.GetDict().FindString("pattern");
    const auto* value = input.GetDict().FindString("value");
    if (!pattern || !value || pattern->size() > 4096 || value->size() > 8192) {
      response.Set("error", "Expected bounded pattern and value strings");
      return response;
    }
    re2::RE2::Options options;
    options.set_log_errors(false);
    options.set_max_mem(16 * 1024 * 1024);
    const re2::RE2 expression(*pattern, options);
    response.Set("compiled", expression.ok());
    response.Set("accepted", expression.ok() && re2::RE2::FullMatch(*value, expression));
    return response;
  }
  auto decoded = xrio::DecodePersona(input);
  response.Set("accepted", decoded.has_value());
  if (decoded.has_value()) {
    response.Set("encoded", xrio::EncodePersona(*decoded));
  } else {
    response.Set("path", decoded.error().path);
    response.Set("reason", decoded.error().reason);
  }
  return response;
}

}  // namespace

int main(int argc, char** argv) {
  // Windows has no constructor from argv: Init reads the process's own command
  // line there, and argv elsewhere.
  base::CommandLine::Init(argc, argv);
  const base::CommandLine& command_line = *base::CommandLine::ForCurrentProcess();
  const bool pattern_mode = argc == 2 && command_line.HasSwitch("pattern");
  if (argc != 1 && !pattern_mode) {
    return 2;
  }
  std::string line;
  char character;
  while (std::cin.get(character)) {
    if (character != '\n') {
      // Bound allocation before reading, rather than after getline allocated.
      if (line.size() == 65536) {
        return 3;
      }
      line.push_back(character);
      continue;
    }
    auto input = base::JSONReader::Read(line, base::JSON_PARSE_RFC, 64);
    if (!input.has_value()) {
      return 4;
    }
    auto output = base::WriteJson(Validate(*input, pattern_mode));
    if (!output.has_value()) {
      return 5;
    }
    std::cout << *output << '\n';
    line.clear();
  }
  return line.empty() && std::cin.eof() && std::cout.good() ? 0 : 6;
}

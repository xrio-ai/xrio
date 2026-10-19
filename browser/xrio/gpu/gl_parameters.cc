// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/gl_parameters.h"

namespace xrio {

// static
GlValue GlParameters::Scalar(double value) {
  return {.components = {value}, .count = 1};
}

// static
GlValue GlParameters::Pair(double first, double second) {
  return {.components = {first, second}, .count = 2};
}

GlParameters::GlParameters(std::vector<std::pair<GLenum, Entry>> entries)
    : entries_(std::move(entries)) {}
GlParameters::GlParameters(const GlParameters&) = default;
GlParameters& GlParameters::operator=(const GlParameters&) = default;
GlParameters::~GlParameters() = default;

std::optional<GlValue> GlParameters::Find(GLenum name, bool webgl2) const {
  const auto found = entries_.find(name);
  if (found == entries_.end() || (found->second.webgl2_only && !webgl2)) {
    return std::nullopt;
  }
  return found->second.value;
}

const GlValue& GlParameters::At(GLenum name) const {
  return entries_.at(name).value;
}

int GlParameters::Get(GLenum name) const {
  return static_cast<int>(At(name).components[0]);
}

}  // namespace xrio

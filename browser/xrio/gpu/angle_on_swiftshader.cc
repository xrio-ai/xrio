// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/angle_on_swiftshader.h"

#include <optional>

#include "ui/gl/gl_implementation.h"

namespace xrio {

bool RequestsAngleOnSwiftShader(const base::CommandLine& command_line) {
  const std::optional<gl::GLImplementationParts> requested =
      gl::GetRequestedGLImplementationFromCommandLine(&command_line);
  return requested.has_value() && gl::IsSwiftShaderGLImplementation(*requested);
}

}  // namespace xrio

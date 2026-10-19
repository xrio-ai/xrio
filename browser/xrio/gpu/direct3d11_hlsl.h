// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_DIRECT3D11_HLSL_H_
#define XRIO_GPU_DIRECT3D11_HLSL_H_

#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "third_party/angle/include/GLSLANG/ShaderLang.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/direct3d11_link.h"
#include "xrio/gpu/direct3d11_parameters.h"
#include "xrio/gpu/webgl_translator.h"

namespace xrio {

// ANGLE's translation of a shader to HLSL for Direct3D 11, with the Direct3D
// 11 parameters, the vendor's workarounds and the extensions enabled when
// the shader compiled. Nothing where the shader does not compile there.
std::optional<Direct3D11Shader> CompileForDirect3D11(
    const Direct3D11Parameters& parameters,
    const SessionGraphics& graphics,
    GLenum shader_type,
    bool webgl2,
    std::string_view source,
    const gfx::ExtensionSet& enabled_extensions);

// The debug text ANGLE's Direct3D backend keeps beside a compiled shader,
// which each link from source adds the link step's HLSL to.
std::string InitialDebugText(const Direct3D11Shader& shader);

// What WEBGL_debug_shaders gives for a shader with that debug text: empty for
// a shader that did not compile.
std::string DebugShaderText(GLenum shader_type, std::string_view debug_text);

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_HLSL_H_

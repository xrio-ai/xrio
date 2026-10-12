// SPDX-License-Identifier: AGPL-3.0-only
// The interface of the port of ANGLE's Direct3D link step: what it reads and
// gives. The port itself, in direct3d11_link.cc, keeps ANGLE's BSD-3-Clause
// license and notice.
#ifndef XRIO_GPU_DIRECT3D11_LINK_H_
#define XRIO_GPU_DIRECT3D11_LINK_H_

#include <string>
#include <vector>

#include "third_party/angle/include/GLSLANG/ShaderVars.h"
#include "ui/gl/gl_bindings.h"

namespace xrio {

// A shader as ANGLE's translator compiled it for Direct3D 11: what libANGLE
// keeps of a compiled shader and the link step reads.
struct Direct3D11Shader {
  Direct3D11Shader();
  Direct3D11Shader(const Direct3D11Shader&);
  Direct3D11Shader& operator=(const Direct3D11Shader&);
  ~Direct3D11Shader();

  GLenum type = GL_NONE;
  int version = 100;
  // The translator's HLSL, with the stubs the link step fills.
  std::string hlsl;
  // The active attributes and output variables, and every varying, in the
  // translator's order.
  std::vector<sh::ShaderVariable> attributes;
  std::vector<sh::ShaderVariable> input_varyings;
  std::vector<sh::ShaderVariable> output_varyings;
  std::vector<sh::ShaderVariable> output_variables;
  int clip_distance_size = 0;
  int cull_distance_size = 0;
};

// The context's limits that the link step reads from libANGLE's caps.
struct Direct3D11LinkLimits {
  unsigned int max_varying_vectors = 0;
  unsigned int max_draw_buffers = 0;
  unsigned int max_dual_source_draw_buffers = 0;
  float min_point_size = 0;
  float max_point_size = 0;
};

// The HLSL that ANGLE's Direct3D 11 link step compiles for a program's
// shaders, which WEBGL_debug_shaders then adds to each shader's text between
// ANGLE's compiler input markers. The vertex shader's also holds the geometry
// shader ANGLE generates for points where the vertex shader writes
// gl_PointSize.
struct Direct3D11LinkText {
  std::string vertex;
  std::string fragment;
};

// The link step for a program of a vertex and a fragment shader, at its
// first link, before Chrome has the program in its program cache.
Direct3D11LinkText LinkForDirect3D11(
    const Direct3D11LinkLimits& limits,
    const Direct3D11Shader& vertex,
    const Direct3D11Shader& fragment,
    const std::vector<std::string>& transform_feedback_varyings,
    bool webgl2);

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_LINK_H_

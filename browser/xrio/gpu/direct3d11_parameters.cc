// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/direct3d11_parameters.h"

#include <utility>
#include <vector>

#include "xrio/gpu/direct3d11_link.h"

namespace xrio {
namespace {

GlValue Scalar(double value) {
  return {.components = {value}, .count = 1};
}

GlValue Pair(double first, double second) {
  return {.components = {first, second}, .count = 2};
}

}  // namespace

Direct3D11Parameters::Direct3D11Parameters(const SessionGraphics& graphics) {
  constexpr int kMaxTextureSize = 16384;
  const int vertex_uniform_vectors =
      graphics.vendor == SessionGraphics::Vendor::kNvidia ? 4095 : 4096;
  std::vector<std::pair<GLenum, Entry>> entries = {
      {GL_MAX_TEXTURE_SIZE, {Scalar(kMaxTextureSize)}},
      {GL_MAX_CUBE_MAP_TEXTURE_SIZE, {Scalar(kMaxTextureSize)}},
      {GL_MAX_RENDERBUFFER_SIZE, {Scalar(kMaxTextureSize)}},
      {GL_MAX_VIEWPORT_DIMS, {Pair(32767, 32767)}},
      {GL_MAX_VERTEX_ATTRIBS, {Scalar(16)}},
      {GL_MAX_VERTEX_UNIFORM_VECTORS, {Scalar(vertex_uniform_vectors)}},
      {GL_MAX_FRAGMENT_UNIFORM_VECTORS, {Scalar(1024)}},
      {GL_MAX_VARYING_VECTORS, {Scalar(30)}},
      {GL_MAX_TEXTURE_IMAGE_UNITS, {Scalar(16)}},
      {GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS, {Scalar(16)}},
      {GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS, {Scalar(32)}},
      {GL_ALIASED_LINE_WIDTH_RANGE, {Pair(1, 1)}},
      {GL_ALIASED_POINT_SIZE_RANGE, {Pair(1, 1024)}},
      {GL_SUBPIXEL_BITS, {Scalar(4)}},
      {GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT, {Scalar(16)}},
      {GL_MAX_DRAW_BUFFERS, {Scalar(8)}},
      {GL_MAX_COLOR_ATTACHMENTS, {Scalar(8)}},
      {GL_MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT, {Scalar(1)}},
      {GL_MAX_VIEWS_OVR, {Scalar(4)}},
      {GL_MAX_3D_TEXTURE_SIZE, {Scalar(2048), true}},
      {GL_MAX_ARRAY_TEXTURE_LAYERS, {Scalar(2048), true}},
      // UINT_MAX less one, which primitive restart reserves.
      {GL_MAX_ELEMENT_INDEX, {Scalar(4294967294.0), true}},
      {GL_MAX_ELEMENTS_INDICES, {Scalar(2147483647), true}},
      {GL_MAX_ELEMENTS_VERTICES, {Scalar(2147483647), true}},
      {GL_MAX_FRAGMENT_INPUT_COMPONENTS, {Scalar(120), true}},
      {GL_MAX_VERTEX_OUTPUT_COMPONENTS, {Scalar(120), true}},
      {GL_MAX_VERTEX_UNIFORM_COMPONENTS,
       {Scalar(vertex_uniform_vectors * 4), true}},
      {GL_MAX_FRAGMENT_UNIFORM_COMPONENTS, {Scalar(4096), true}},
      {GL_MAX_VARYING_COMPONENTS, {Scalar(120), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS, {Scalar(120), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS, {Scalar(4), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS, {Scalar(4), true}},
      {GL_MAX_VERTEX_UNIFORM_BLOCKS, {Scalar(12), true}},
      {GL_MAX_FRAGMENT_UNIFORM_BLOCKS, {Scalar(12), true}},
      {GL_MAX_COMBINED_UNIFORM_BLOCKS, {Scalar(24), true}},
      {GL_MAX_UNIFORM_BUFFER_BINDINGS, {Scalar(24), true}},
      {GL_MAX_UNIFORM_BLOCK_SIZE, {Scalar(65536), true}},
      {GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT, {Scalar(256), true}},
      {GL_MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS,
       {Scalar(12 * 16384 + vertex_uniform_vectors * 4), true}},
      {GL_MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS,
       {Scalar(12 * 16384 + 4096), true}},
      {GL_MAX_PROGRAM_TEXEL_OFFSET, {Scalar(7), true}},
      {GL_MIN_PROGRAM_TEXEL_OFFSET, {Scalar(-8), true}},
      {GL_MAX_TEXTURE_LOD_BIAS, {Scalar(2), true}},
      {GL_MAX_SERVER_WAIT_TIMEOUT, {Scalar(0), true}},
      {GL_MAX_CLIP_DISTANCES_EXT, {Scalar(8), true}},
      {GL_MAX_CULL_DISTANCES_EXT, {Scalar(8), true}},
      {GL_MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT, {Scalar(8), true}},
  };
  entries_ = base::flat_map<GLenum, Entry>(std::move(entries));
}

Direct3D11Parameters::Direct3D11Parameters(const Direct3D11Parameters&) =
    default;
Direct3D11Parameters& Direct3D11Parameters::operator=(
    const Direct3D11Parameters&) = default;
Direct3D11Parameters::~Direct3D11Parameters() = default;

std::optional<GlValue> Direct3D11Parameters::Find(GLenum name,
                                                  bool webgl2) const {
  const auto found = entries_.find(name);
  if (found == entries_.end() || (found->second.webgl2_only && !webgl2)) {
    return std::nullopt;
  }
  return found->second.value;
}

const GlValue& Direct3D11Parameters::At(GLenum name) const {
  return entries_.at(name).value;
}

int Direct3D11Parameters::Get(GLenum name) const {
  return static_cast<int>(At(name).components[0]);
}

Direct3D11LinkLimits Direct3D11Parameters::LinkLimits() const {
  const GlValue& point_sizes = At(GL_ALIASED_POINT_SIZE_RANGE);
  return {
      .max_varying_vectors =
          static_cast<unsigned int>(Get(GL_MAX_VARYING_VECTORS)),
      .max_draw_buffers = static_cast<unsigned int>(Get(GL_MAX_DRAW_BUFFERS)),
      .max_dual_source_draw_buffers =
          static_cast<unsigned int>(Get(GL_MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT)),
      .min_point_size = static_cast<float>(point_sizes.components[0]),
      .max_point_size = static_cast<float>(point_sizes.components[1]),
  };
}

}  // namespace xrio

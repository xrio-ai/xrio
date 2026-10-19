// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/linux_gl.h"

#include <array>
#include <utility>
#include <vector>

#include "base/strings/strcat.h"
#include "xrio/gpu/webgl_translator.h"

namespace xrio {
namespace {

using Driver = LinuxGl::Driver;
using Backend = LinuxGl::Backend;

// The parameters ANGLE reports for WebGL from each driver, the same under
// OpenGL ES and desktop OpenGL: Mesa's Intel driver as measured on Ice Lake
// graphics, and NVIDIA's driver 580 as measured on a GeForce RTX 4060 Ti.
std::vector<std::pair<GLenum, GlParameters::Entry>> DriverEntries(
    Driver driver) {
  constexpr auto Scalar = GlParameters::Scalar;
  constexpr auto Pair = GlParameters::Pair;
  const bool nvidia = driver == Driver::kNvidia;
  const double max_texture_size = nvidia ? 32768 : 16384;
  return {
      {GL_MAX_TEXTURE_SIZE, {Scalar(max_texture_size)}},
      {GL_MAX_CUBE_MAP_TEXTURE_SIZE, {Scalar(max_texture_size)}},
      {GL_MAX_RENDERBUFFER_SIZE, {Scalar(max_texture_size)}},
      {GL_MAX_VIEWPORT_DIMS, {Pair(max_texture_size, max_texture_size)}},
      {GL_MAX_VERTEX_ATTRIBS, {Scalar(16)}},
      {GL_MAX_VERTEX_UNIFORM_VECTORS, {Scalar(1024)}},
      {GL_MAX_FRAGMENT_UNIFORM_VECTORS, {Scalar(1024)}},
      {GL_MAX_VARYING_VECTORS, {Scalar(nvidia ? 31 : 32)}},
      {GL_MAX_TEXTURE_IMAGE_UNITS, {Scalar(32)}},
      {GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS, {Scalar(32)}},
      {GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS, {Scalar(64)}},
      {GL_ALIASED_LINE_WIDTH_RANGE, {Pair(1, nvidia ? 10 : 7.375)}},
      {GL_ALIASED_POINT_SIZE_RANGE, {Pair(1, nvidia ? 2047 : 255)}},
      {GL_SUBPIXEL_BITS, {Scalar(4)}},
      {GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT, {Scalar(16)}},
      {GL_MAX_DRAW_BUFFERS, {Scalar(8)}},
      {GL_MAX_COLOR_ATTACHMENTS, {Scalar(8)}},
      {GL_MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT, {Scalar(1)}},
      // ANGLE's OpenGL backend gives the smaller of the array layers and the
      // drivers' 16 viewports, which libANGLE's Context then caps at its
      // IMPLEMENTATION_ANGLE_MULTIVIEW_MAX_VIEWS, 4, as on every backend.
      {GL_MAX_VIEWS_OVR, {Scalar(4)}},
      {GL_MAX_3D_TEXTURE_SIZE, {Scalar(nvidia ? 16384 : 2048), true}},
      {GL_MAX_ARRAY_TEXTURE_LAYERS, {Scalar(2048), true}},
      // UINT_MAX less one, which primitive restart reserves.
      {GL_MAX_ELEMENT_INDEX, {Scalar(4294967294.0), true}},
      {GL_MAX_ELEMENTS_INDICES, {Scalar(nvidia ? 1048576 : 3000), true}},
      {GL_MAX_ELEMENTS_VERTICES, {Scalar(nvidia ? 1048576 : 3000), true}},
      {GL_MAX_FRAGMENT_INPUT_COMPONENTS, {Scalar(128), true}},
      {GL_MAX_VERTEX_OUTPUT_COMPONENTS, {Scalar(128), true}},
      {GL_MAX_VERTEX_UNIFORM_COMPONENTS, {Scalar(4096), true}},
      {GL_MAX_FRAGMENT_UNIFORM_COMPONENTS, {Scalar(4096), true}},
      {GL_MAX_VARYING_COMPONENTS, {Scalar(nvidia ? 124 : 128), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS,
       {Scalar(nvidia ? 128 : 64), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS, {Scalar(4), true}},
      {GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS, {Scalar(4), true}},
      {GL_MAX_VERTEX_UNIFORM_BLOCKS, {Scalar(nvidia ? 14 : 15), true}},
      {GL_MAX_FRAGMENT_UNIFORM_BLOCKS, {Scalar(nvidia ? 14 : 15), true}},
      {GL_MAX_COMBINED_UNIFORM_BLOCKS, {Scalar(nvidia ? 42 : 45), true}},
      {GL_MAX_UNIFORM_BUFFER_BINDINGS, {Scalar(72), true}},
      {GL_MAX_UNIFORM_BLOCK_SIZE, {Scalar(65536), true}},
      {GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT, {Scalar(nvidia ? 256 : 32), true}},
      {GL_MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS,
       {Scalar(nvidia ? 233472 : 262144), true}},
      {GL_MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS,
       {Scalar(nvidia ? 233472 : 262144), true}},
      {GL_MAX_PROGRAM_TEXEL_OFFSET, {Scalar(7), true}},
      {GL_MIN_PROGRAM_TEXEL_OFFSET, {Scalar(-8), true}},
      {GL_MAX_TEXTURE_LOD_BIAS, {Scalar(15), true}},
      // Mesa waits without a limit: 0x7fffffff7fffffff, which a page reads
      // as the nearest double. NVIDIA reports none.
      {GL_MAX_SERVER_WAIT_TIMEOUT,
       {Scalar(nvidia ? 0 : 9223372034707292159.0), true}},
      {GL_MAX_CLIP_DISTANCES_EXT, {Scalar(8), true}},
      {GL_MAX_CULL_DISTANCES_EXT, {Scalar(8), true}},
      {GL_MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT, {Scalar(8), true}},
  };
}

// What ANGLE's OpenGL ES backend lacks on Mesa that the host's ANGLE may
// offer: shader texture LOD in WebGL 1, the polygon mode, multiview, which
// ANGLE builds only on desktop OpenGL's viewport arrays, and the provoking
// vertex, which it builds only on desktop OpenGL.
constexpr std::array<std::string_view, 5> kHiddenOnOpenGlEs = {
    "GL_EXT_shader_texture_lod", "GL_ANGLE_polygon_mode",
    "GL_OVR_multiview",          "GL_OVR_multiview2",
    "GL_ANGLE_provoking_vertex",
};

// The vendor ANGLE names for the driver.
std::string_view VendorName(Driver driver) {
  return driver == Driver::kNvidia ? "NVIDIA Corporation" : "Intel";
}

// libANGLE's options for a WebGL shader, with those ANGLE's OpenGL backend
// adds for a hardened context on the driver.
ShCompileOptions CompileOptions(Driver driver, Backend backend) {
  ShCompileOptions options = WebGlCompileOptions();
  options.initOutputVariables = true;
  options.disableARBTextureRectangle = true;
  options.clampIndirectArrayBounds = true;
  options.initializeUninitializedLocals = true;
  if (backend == Backend::kOpenGl) {
    // Multiview over the viewport arrays both drivers have.
    options.initializeBuiltinsForInstancedMultiview = true;
    options.selectViewInNvGLSLVertexShader = true;
  }
  if (driver == Driver::kNvidia) {
    options.emulateAtan2FloatFunction = true;
    options.clampFragDepth = true;
    options.rewriteRepeatedAssignToSwizzled = true;
    options.clampPointSize = true;
    options.scalarizeVecAndMatConstructorArgs = true;
  }
  return options;
}

}  // namespace

// static
std::optional<LinuxGl> LinuxGl::For(const SessionGraphics& graphics) {
  if (!graphics.IsLinux() || !graphics.display_server ||
      !SessionGraphics::PresentsOnLinux(graphics.vendor, graphics.device_id,
                                        *graphics.display_server)) {
    return std::nullopt;
  }
  const bool nvidia = graphics.vendor == SessionGraphics::Vendor::kNvidia;
  const bool astc_hdr =
      !nvidia && SessionGraphics::IntelHasAstcHdr(graphics.device_id);
  return LinuxGl(nvidia ? Driver::kNvidia : Driver::kMesa,
                 *graphics.display_server ==
                         SessionGraphics::DisplayServer::kWayland
                     ? Backend::kOpenGlEs
                     : Backend::kOpenGl,
                 astc_hdr);
}

LinuxGl::LinuxGl(Driver driver, Backend backend, bool astc_hdr)
    : driver_(driver), backend_(backend), parameters_(DriverEntries(driver)) {
  if (driver == Driver::kNvidia) {
    hidden_extensions_.insert(hidden_extensions_.end(),
                              kAstcAndEtcExtensions.begin(),
                              kAstcAndEtcExtensions.end());
  }
  if (backend == Backend::kOpenGlEs) {
    hidden_extensions_.insert(hidden_extensions_.end(),
                              kHiddenOnOpenGlEs.begin(),
                              kHiddenOnOpenGlEs.end());
  }
  // Mesa's format table (isl_format.c, at Mesa 26.0) gives big cores ASTC LDR
  // from Gen9 and HDR from Gen11. NVIDIA's list holds it already.
  if (driver == Driver::kMesa && !astc_hdr) {
    hidden_extensions_.push_back("GL_KHR_texture_compression_astc_hdr");
  }
}
LinuxGl::LinuxGl(const LinuxGl&) = default;
LinuxGl& LinuxGl::operator=(const LinuxGl&) = default;
LinuxGl::~LinuxGl() = default;

std::string LinuxGl::UnmaskedVendor() const {
  return base::StrCat({"Google Inc. (", VendorName(driver_), ")"});
}

std::string LinuxGl::UnmaskedRenderer(std::string_view description) const {
  // ANGLE keeps "OpenGL", or "OpenGL ES", and the first word of the driver's
  // version string: Mesa's "4.6 (Core Profile) Mesa 26.0.8" gives
  // "OpenGL 4.6", NVIDIA's "4.5.0 NVIDIA 580.105.08" "OpenGL 4.5.0".
  std::string_view version = "OpenGL ES 3.2";
  if (backend_ == Backend::kOpenGl) {
    version = driver_ == Driver::kNvidia ? "OpenGL 4.5.0" : "OpenGL 4.6";
  }
  return base::StrCat(
      {"ANGLE (", VendorName(driver_), ", ", description, ", ", version, ")"});
}

base::span<const std::string_view> LinuxGl::HiddenExtensions() const {
  return hidden_extensions_;
}

std::string LinuxGl::Translate(
    int max_samples,
    GLenum shader_type,
    bool webgl2,
    std::string_view source,
    const gfx::ExtensionSet& enabled_extensions) const {
  std::string translated;
  CompileWebGlShader(
      shader_type, webgl2,
      backend_ == Backend::kOpenGlEs ? SH_ESSL_OUTPUT : SH_GLSL_450_CORE_OUTPUT,
      TranslatorResources(parameters_, max_samples, webgl2, enabled_extensions),
      source, CompileOptions(driver_, backend_),
      [&](ShHandle compiler) { translated = sh::GetObjectCode(compiler); });
  return translated;
}

}  // namespace xrio

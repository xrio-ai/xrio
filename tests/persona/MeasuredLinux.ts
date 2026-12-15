// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { PersonaLinuxDesktop } from "xrio-contract"

// What Google Chrome reported on Linux desktops, which a Linux Persona's
// Session must report too. On two machines:
//
// - a 14-inch laptop with Ubuntu 26.04.1 as installed: GNOME 50 on Wayland,
//   the Yaru theme with its orange accent, Intel Iris Plus Graphics G1 of Ice
//   Lake, which Mesa 26.0.8 names UHD Graphics, its 1920x1080 panel at 125%,
//   PipeWire, the US keyboard layout and 8 GB of memory, which it reports as
//   7,278,104,576 bytes;
// - a virtual machine with an NVIDIA GeForce RTX 4060 Ti on NVIDIA's driver
//   580, running KDE Plasma 5 on X11 on Ubuntu 22.04, with the Breeze theme
//   and a 44-pixel panel at the bottom of its virtual 1920x1080 monitor at
//   100%.
//
// Chrome for Testing 154.0.8037.97, the version Xrio Browser ran then, gave the
// same values as Google Chrome 155 wherever both ran, except for what Google
// Chrome alone has (its brand, Widevine and its network voices) and for the
// warning bar Chrome for Testing shows above the page. The values that depend
// on the version are Chrome for Testing's; the window, the system colors and
// the fonts are Google Chrome 155's.
//
// And on four desktops run headless in containers of their distributions'
// default installations, with Google Chrome 155.0.8059.84: Ubuntu 24.04's
// GNOME 46 on Wayland and on Xorg, Linux Mint 22.3's Cinnamon 6.6 and Debian
// 13's GNOME 48 on Wayland. They gave their windows, system colors and fonts;
// the Sessions modeled on them take every other value from the two machines.
// Their maximized windows came later, from the same containers with Google
// Chrome 157.0.8103.78, and the laptop's from its Google Chrome 155.
// Mint's container holds the font packages and fontconfig configuration of
// Mint's image. An install from that image has them less
// language-selector-common, which Mint's installer removes, so Mint's script
// samples were measured again in a container without it.

/**
 * WebGL as Chrome reports it on Linux, by display server and GPU driver:
 * ANGLE's OpenGL ES backend under Wayland, desktop OpenGL under X11. The
 * laptop under X11 was measured under XWayland, in Google Chrome 155 only.
 * From Chromium 159, WebGL 2 also offers `WEBGL_shader_pixel_local_storage`
 * wherever ANGLE has it, as its OpenGL backend has on desktop OpenGL 4.2 and
 * on OpenGL ES 3.1 with fragment images (`renderergl_utils.cpp`), as all
 * three drivers here are; that extension is from source.
 */
export const linuxGraphics = {
  /** The laptop's Intel GPU under Wayland, through Mesa's OpenGL ES. */
  wayland: {
    "unmaskedVendor": "Google Inc. (Intel)",
    "unmaskedRenderer": "ANGLE (Intel, Mesa Intel(R) UHD Graphics (ICL GT1), OpenGL ES 3.2)",
    "webgl": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
        "MAX_TEXTURE_SIZE": 16384,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
        "MAX_RENDERBUFFER_SIZE": 16384,
        "MAX_VIEWPORT_DIMS": [
          16384,
          16384
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 32,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          7.375
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          255
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1
      },
      "extensions": [
        "ANGLE_instanced_arrays",
        "EXT_blend_minmax",
        "EXT_clip_control",
        "EXT_color_buffer_half_float",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query",
        "EXT_float_blend",
        "EXT_frag_depth",
        "EXT_polygon_offset_clamp",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_sRGB",
        "KHR_parallel_shader_compile",
        "OES_element_index_uint",
        "OES_fbo_render_mipmap",
        "OES_standard_derivatives",
        "OES_texture_float",
        "OES_texture_float_linear",
        "OES_texture_half_float",
        "OES_texture_half_float_linear",
        "OES_vertex_array_object",
        "WEBGL_blend_func_extended",
        "WEBGL_color_buffer_float",
        "WEBGL_compressed_texture_astc",
        "WEBGL_compressed_texture_etc",
        "WEBGL_compressed_texture_etc1",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_depth_texture",
        "WEBGL_draw_buffers",
        "WEBGL_lose_context",
        "WEBGL_multi_draw"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": null,
        "MAX_CULL_DISTANCES_EXT": null,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": null,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919,
          37808,
          37840,
          37809,
          37841,
          37810,
          37842,
          37811,
          37843,
          37812,
          37844,
          37813,
          37845,
          37814,
          37846,
          37815,
          37847,
          37816,
          37848,
          37817,
          37849,
          37818,
          37850,
          37819,
          37851,
          37820,
          37852,
          37821,
          37853,
          37488,
          37489,
          37492,
          37493,
          37494,
          37495,
          37490,
          37491,
          37496,
          37497,
          36196
        ]
      }
    },
    "webgl2": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)",
        "MAX_TEXTURE_SIZE": 16384,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
        "MAX_RENDERBUFFER_SIZE": 16384,
        "MAX_VIEWPORT_DIMS": [
          16384,
          16384
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 32,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          7.375
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          255
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1,
        "MAX_3D_TEXTURE_SIZE": 2048,
        "MAX_ARRAY_TEXTURE_LAYERS": 2048,
        "MAX_COLOR_ATTACHMENTS": 8,
        "MAX_DRAW_BUFFERS": 8,
        "MAX_ELEMENT_INDEX": 4294967294,
        "MAX_ELEMENTS_INDICES": 3000,
        "MAX_ELEMENTS_VERTICES": 3000,
        "MAX_FRAGMENT_INPUT_COMPONENTS": 128,
        "MAX_VERTEX_OUTPUT_COMPONENTS": 128,
        "MAX_VERTEX_UNIFORM_COMPONENTS": 4096,
        "MAX_FRAGMENT_UNIFORM_COMPONENTS": 4096,
        "MAX_VARYING_COMPONENTS": 128,
        "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS": 64,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS": 4,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS": 4,
        "MAX_VERTEX_UNIFORM_BLOCKS": 15,
        "MAX_FRAGMENT_UNIFORM_BLOCKS": 15,
        "MAX_COMBINED_UNIFORM_BLOCKS": 45,
        "MAX_UNIFORM_BUFFER_BINDINGS": 72,
        "MAX_UNIFORM_BLOCK_SIZE": 65536,
        "UNIFORM_BUFFER_OFFSET_ALIGNMENT": 32,
        "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS": 262144,
        "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS": 262144,
        "MAX_SAMPLES": 16,
        "MAX_PROGRAM_TEXEL_OFFSET": 7,
        "MIN_PROGRAM_TEXEL_OFFSET": -8,
        "MAX_TEXTURE_LOD_BIAS": 15,
        "MAX_SERVER_WAIT_TIMEOUT": 9223372034707292000,
        "MAX_CLIENT_WAIT_TIMEOUT_WEBGL": 0
      },
      "extensions": [
        "EXT_clip_control",
        "EXT_color_buffer_float",
        "EXT_color_buffer_half_float",
        "EXT_conservative_depth",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query_webgl2",
        "EXT_float_blend",
        "EXT_polygon_offset_clamp",
        "EXT_render_snorm",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_texture_norm16",
        "KHR_parallel_shader_compile",
        "NV_shader_noperspective_interpolation",
        "OES_draw_buffers_indexed",
        "OES_sample_variables",
        "OES_shader_multisample_interpolation",
        "OES_texture_float_linear",
        "WEBGL_blend_func_extended",
        "WEBGL_clip_cull_distance",
        "WEBGL_compressed_texture_astc",
        "WEBGL_compressed_texture_etc",
        "WEBGL_compressed_texture_etc1",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_lose_context",
        "WEBGL_multi_draw",
        "WEBGL_shader_pixel_local_storage",
        "WEBGL_stencil_texturing"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": 8,
        "MAX_CULL_DISTANCES_EXT": 8,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": 8,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919,
          37808,
          37840,
          37809,
          37841,
          37810,
          37842,
          37811,
          37843,
          37812,
          37844,
          37813,
          37845,
          37814,
          37846,
          37815,
          37847,
          37816,
          37848,
          37817,
          37849,
          37818,
          37850,
          37819,
          37851,
          37820,
          37852,
          37821,
          37853,
          37488,
          37489,
          37492,
          37493,
          37494,
          37495,
          37490,
          37491,
          37496,
          37497,
          36196
        ]
      }
    },
    "sampleCounts": {
      "RGBA8": [
        16,
        8,
        4,
        2
      ],
      "RGBA16F": [
        16,
        8,
        4,
        2
      ],
      "DEPTH24_STENCIL8": [
        16,
        8,
        4,
        2
      ],
      "R8UI": []
    },
    "precision": {
      "VERTEX_SHADER/LOW_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/MEDIUM_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/HIGH_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/LOW_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/MEDIUM_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/HIGH_INT": [
        31,
        30,
        0
      ]
    },
    "translatedVertexShader":
      "attribute highp vec2 _up;\nvoid main(){\n  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n  const highp float sbbb = 0.0;\n  const highp float sbbc = 1.0;\n  (gl_Position = vec4(_up, sbbb, sbbc));\n}\n"
  },
  /** The same GPU under X11, through Mesa's desktop OpenGL. */
  x11: {
    "unmaskedVendor": "Google Inc. (Intel)",
    "unmaskedRenderer": "ANGLE (Intel, Mesa Intel(R) UHD Graphics (ICL GT1), OpenGL 4.6)",
    "webgl": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
        "MAX_TEXTURE_SIZE": 16384,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
        "MAX_RENDERBUFFER_SIZE": 16384,
        "MAX_VIEWPORT_DIMS": [
          16384,
          16384
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 32,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          7.375
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          255
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1
      },
      "extensions": [
        "ANGLE_instanced_arrays",
        "EXT_blend_minmax",
        "EXT_clip_control",
        "EXT_color_buffer_half_float",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query",
        "EXT_float_blend",
        "EXT_frag_depth",
        "EXT_polygon_offset_clamp",
        "EXT_shader_texture_lod",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_sRGB",
        "KHR_parallel_shader_compile",
        "OES_element_index_uint",
        "OES_fbo_render_mipmap",
        "OES_standard_derivatives",
        "OES_texture_float",
        "OES_texture_float_linear",
        "OES_texture_half_float",
        "OES_texture_half_float_linear",
        "OES_vertex_array_object",
        "WEBGL_blend_func_extended",
        "WEBGL_color_buffer_float",
        "WEBGL_compressed_texture_astc",
        "WEBGL_compressed_texture_etc",
        "WEBGL_compressed_texture_etc1",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_depth_texture",
        "WEBGL_draw_buffers",
        "WEBGL_lose_context",
        "WEBGL_multi_draw",
        "WEBGL_polygon_mode"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": null,
        "MAX_CULL_DISTANCES_EXT": null,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": null,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919,
          37808,
          37840,
          37809,
          37841,
          37810,
          37842,
          37811,
          37843,
          37812,
          37844,
          37813,
          37845,
          37814,
          37846,
          37815,
          37847,
          37816,
          37848,
          37817,
          37849,
          37818,
          37850,
          37819,
          37851,
          37820,
          37852,
          37821,
          37853,
          37488,
          37489,
          37492,
          37493,
          37494,
          37495,
          37490,
          37491,
          37496,
          37497,
          36196
        ]
      }
    },
    "webgl2": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)",
        "MAX_TEXTURE_SIZE": 16384,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
        "MAX_RENDERBUFFER_SIZE": 16384,
        "MAX_VIEWPORT_DIMS": [
          16384,
          16384
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 32,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          7.375
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          255
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1,
        "MAX_3D_TEXTURE_SIZE": 2048,
        "MAX_ARRAY_TEXTURE_LAYERS": 2048,
        "MAX_COLOR_ATTACHMENTS": 8,
        "MAX_DRAW_BUFFERS": 8,
        "MAX_ELEMENT_INDEX": 4294967294,
        "MAX_ELEMENTS_INDICES": 3000,
        "MAX_ELEMENTS_VERTICES": 3000,
        "MAX_FRAGMENT_INPUT_COMPONENTS": 128,
        "MAX_VERTEX_OUTPUT_COMPONENTS": 128,
        "MAX_VERTEX_UNIFORM_COMPONENTS": 4096,
        "MAX_FRAGMENT_UNIFORM_COMPONENTS": 4096,
        "MAX_VARYING_COMPONENTS": 128,
        "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS": 64,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS": 4,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS": 4,
        "MAX_VERTEX_UNIFORM_BLOCKS": 15,
        "MAX_FRAGMENT_UNIFORM_BLOCKS": 15,
        "MAX_COMBINED_UNIFORM_BLOCKS": 45,
        "MAX_UNIFORM_BUFFER_BINDINGS": 72,
        "MAX_UNIFORM_BLOCK_SIZE": 65536,
        "UNIFORM_BUFFER_OFFSET_ALIGNMENT": 32,
        "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS": 262144,
        "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS": 262144,
        "MAX_SAMPLES": 16,
        "MAX_PROGRAM_TEXEL_OFFSET": 7,
        "MIN_PROGRAM_TEXEL_OFFSET": -8,
        "MAX_TEXTURE_LOD_BIAS": 15,
        "MAX_SERVER_WAIT_TIMEOUT": 9223372034707292000,
        "MAX_CLIENT_WAIT_TIMEOUT_WEBGL": 0
      },
      "extensions": [
        "EXT_clip_control",
        "EXT_color_buffer_float",
        "EXT_color_buffer_half_float",
        "EXT_conservative_depth",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query_webgl2",
        "EXT_float_blend",
        "EXT_polygon_offset_clamp",
        "EXT_render_snorm",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_texture_norm16",
        "KHR_parallel_shader_compile",
        "NV_shader_noperspective_interpolation",
        "OES_draw_buffers_indexed",
        "OES_sample_variables",
        "OES_shader_multisample_interpolation",
        "OES_texture_float_linear",
        "OVR_multiview2",
        "WEBGL_blend_func_extended",
        "WEBGL_clip_cull_distance",
        "WEBGL_compressed_texture_astc",
        "WEBGL_compressed_texture_etc",
        "WEBGL_compressed_texture_etc1",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_lose_context",
        "WEBGL_multi_draw",
        "WEBGL_polygon_mode",
        "WEBGL_provoking_vertex",
        "WEBGL_shader_pixel_local_storage",
        "WEBGL_stencil_texturing"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": 8,
        "MAX_CULL_DISTANCES_EXT": 8,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": 8,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919,
          37808,
          37840,
          37809,
          37841,
          37810,
          37842,
          37811,
          37843,
          37812,
          37844,
          37813,
          37845,
          37814,
          37846,
          37815,
          37847,
          37816,
          37848,
          37817,
          37849,
          37818,
          37850,
          37819,
          37851,
          37820,
          37852,
          37821,
          37853,
          37488,
          37489,
          37492,
          37493,
          37494,
          37495,
          37490,
          37491,
          37496,
          37497,
          36196
        ]
      }
    },
    "sampleCounts": {
      "RGBA8": [
        16,
        8,
        4,
        2
      ],
      "RGBA16F": [
        16,
        8,
        4,
        2
      ],
      "DEPTH24_STENCIL8": [
        16,
        8,
        4,
        2
      ],
      "R8UI": []
    },
    "precision": {
      "VERTEX_SHADER/LOW_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/MEDIUM_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/HIGH_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/LOW_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/MEDIUM_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/HIGH_INT": [
        31,
        30,
        0
      ]
    },
    "translatedVertexShader":
      "#version 450\nin vec2 _up;\nvoid main(){\n  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n  (gl_Position = vec4(_up, 0.0, 1.0));\n}\n"
  },
  /** The desktop's NVIDIA GPU under X11, through NVIDIA's desktop OpenGL. */
  nvidiaX11: {
    "unmaskedVendor": "Google Inc. (NVIDIA Corporation)",
    "unmaskedRenderer": "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060 Ti/PCIe/SSE2, OpenGL 4.5.0)",
    "webgl": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
        "MAX_TEXTURE_SIZE": 32768,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 32768,
        "MAX_RENDERBUFFER_SIZE": 32768,
        "MAX_VIEWPORT_DIMS": [
          32768,
          32768
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 31,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          10
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          2047
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1
      },
      "extensions": [
        "ANGLE_instanced_arrays",
        "EXT_blend_minmax",
        "EXT_clip_control",
        "EXT_color_buffer_half_float",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query",
        "EXT_float_blend",
        "EXT_frag_depth",
        "EXT_polygon_offset_clamp",
        "EXT_shader_texture_lod",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_sRGB",
        "KHR_parallel_shader_compile",
        "OES_element_index_uint",
        "OES_fbo_render_mipmap",
        "OES_standard_derivatives",
        "OES_texture_float",
        "OES_texture_float_linear",
        "OES_texture_half_float",
        "OES_texture_half_float_linear",
        "OES_vertex_array_object",
        "WEBGL_blend_func_extended",
        "WEBGL_color_buffer_float",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_depth_texture",
        "WEBGL_draw_buffers",
        "WEBGL_lose_context",
        "WEBGL_multi_draw",
        "WEBGL_polygon_mode"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": null,
        "MAX_CULL_DISTANCES_EXT": null,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": null,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919
        ]
      }
    },
    "webgl2": {
      "parameters": {
        "VENDOR": "WebKit",
        "RENDERER": "WebKit WebGL",
        "VERSION": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
        "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)",
        "MAX_TEXTURE_SIZE": 32768,
        "MAX_CUBE_MAP_TEXTURE_SIZE": 32768,
        "MAX_RENDERBUFFER_SIZE": 32768,
        "MAX_VIEWPORT_DIMS": [
          32768,
          32768
        ],
        "MAX_VERTEX_ATTRIBS": 16,
        "MAX_VERTEX_UNIFORM_VECTORS": 1024,
        "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
        "MAX_VARYING_VECTORS": 31,
        "MAX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 32,
        "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 64,
        "ALIASED_LINE_WIDTH_RANGE": [
          1,
          10
        ],
        "ALIASED_POINT_SIZE_RANGE": [
          1,
          2047
        ],
        "SUBPIXEL_BITS": 4,
        "RED_BITS": 8,
        "GREEN_BITS": 8,
        "BLUE_BITS": 8,
        "ALPHA_BITS": 8,
        "DEPTH_BITS": 24,
        "STENCIL_BITS": 0,
        "SAMPLES": 4,
        "SAMPLE_BUFFERS": 1,
        "MAX_3D_TEXTURE_SIZE": 16384,
        "MAX_ARRAY_TEXTURE_LAYERS": 2048,
        "MAX_COLOR_ATTACHMENTS": 8,
        "MAX_DRAW_BUFFERS": 8,
        "MAX_ELEMENT_INDEX": 4294967294,
        "MAX_ELEMENTS_INDICES": 1048576,
        "MAX_ELEMENTS_VERTICES": 1048576,
        "MAX_FRAGMENT_INPUT_COMPONENTS": 128,
        "MAX_VERTEX_OUTPUT_COMPONENTS": 128,
        "MAX_VERTEX_UNIFORM_COMPONENTS": 4096,
        "MAX_FRAGMENT_UNIFORM_COMPONENTS": 4096,
        "MAX_VARYING_COMPONENTS": 124,
        "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS": 128,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS": 4,
        "MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS": 4,
        "MAX_VERTEX_UNIFORM_BLOCKS": 14,
        "MAX_FRAGMENT_UNIFORM_BLOCKS": 14,
        "MAX_COMBINED_UNIFORM_BLOCKS": 42,
        "MAX_UNIFORM_BUFFER_BINDINGS": 72,
        "MAX_UNIFORM_BLOCK_SIZE": 65536,
        "UNIFORM_BUFFER_OFFSET_ALIGNMENT": 256,
        "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS": 233472,
        "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS": 233472,
        "MAX_SAMPLES": 8,
        "MAX_PROGRAM_TEXEL_OFFSET": 7,
        "MIN_PROGRAM_TEXEL_OFFSET": -8,
        "MAX_TEXTURE_LOD_BIAS": 15,
        "MAX_SERVER_WAIT_TIMEOUT": 0,
        "MAX_CLIENT_WAIT_TIMEOUT_WEBGL": 0
      },
      "extensions": [
        "EXT_clip_control",
        "EXT_color_buffer_float",
        "EXT_color_buffer_half_float",
        "EXT_conservative_depth",
        "EXT_depth_clamp",
        "EXT_disjoint_timer_query_webgl2",
        "EXT_float_blend",
        "EXT_polygon_offset_clamp",
        "EXT_render_snorm",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
        "EXT_texture_filter_anisotropic",
        "EXT_texture_mirror_clamp_to_edge",
        "EXT_texture_norm16",
        "KHR_parallel_shader_compile",
        "NV_shader_noperspective_interpolation",
        "OES_draw_buffers_indexed",
        "OES_sample_variables",
        "OES_shader_multisample_interpolation",
        "OES_texture_float_linear",
        "OVR_multiview2",
        "WEBGL_blend_func_extended",
        "WEBGL_clip_cull_distance",
        "WEBGL_compressed_texture_s3tc",
        "WEBGL_compressed_texture_s3tc_srgb",
        "WEBGL_debug_renderer_info",
        "WEBGL_debug_shaders",
        "WEBGL_lose_context",
        "WEBGL_multi_draw",
        "WEBGL_polygon_mode",
        "WEBGL_provoking_vertex",
        "WEBGL_shader_pixel_local_storage",
        "WEBGL_stencil_texturing"
      ],
      "extensionParameters": {
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT": 16,
        "MAX_DRAW_BUFFERS_WEBGL": 8,
        "MAX_COLOR_ATTACHMENTS_WEBGL": 8,
        "MAX_CLIP_DISTANCES_EXT": 8,
        "MAX_CULL_DISTANCES_EXT": 8,
        "MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT": 8,
        "MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL": 1,
        "COMPRESSED_TEXTURE_FORMATS": [
          36492,
          36493,
          36494,
          36495,
          36283,
          36284,
          36285,
          36286,
          33776,
          33777,
          33778,
          33779,
          35916,
          35917,
          35918,
          35919
        ]
      }
    },
    "sampleCounts": {
      "RGBA8": [
        8,
        4,
        2
      ],
      "RGBA16F": [
        8,
        4,
        2
      ],
      "DEPTH24_STENCIL8": [
        8,
        4,
        2
      ],
      "R8UI": []
    },
    "precision": {
      "VERTEX_SHADER/LOW_FLOAT": [
        15,
        15,
        10
      ],
      "VERTEX_SHADER/MEDIUM_FLOAT": [
        15,
        15,
        10
      ],
      "VERTEX_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "VERTEX_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "VERTEX_SHADER/HIGH_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/LOW_FLOAT": [
        15,
        15,
        10
      ],
      "FRAGMENT_SHADER/MEDIUM_FLOAT": [
        15,
        15,
        10
      ],
      "FRAGMENT_SHADER/HIGH_FLOAT": [
        127,
        127,
        23
      ],
      "FRAGMENT_SHADER/LOW_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/MEDIUM_INT": [
        31,
        30,
        0
      ],
      "FRAGMENT_SHADER/HIGH_INT": [
        31,
        30,
        0
      ]
    },
    "translatedVertexShader":
      "#version 450\nvec4 sbbb(in vec2 sbbc, in float sbbd, in float sbbe){\n  return vec4(sbbc.x, sbbc.y, sbbd, sbbe);\n}\nin vec2 _up;\nvoid main(){\n  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n  (gl_Position = sbbb(_up, 0.0, 1.0));\n}\n"
  },
  /** What WebGPU gives without an adapter: Chrome on Linux gives these GPUs none. */
  webgpu: {
    "preferredCanvasFormat": "rgba8unorm",
    "wgslLanguageFeatures": [
      "buffer_view",
      "immediate_address_space",
      "linear_indexing",
      "packed_4x8_integer_dot_product",
      "pointer_composite_access",
      "readonly_and_readwrite_storage_textures",
      "subgroup_id",
      "subgroup_uniformity",
      "swizzle_assignment",
      "texture_and_sampler_let",
      "texture_formats_tier1",
      "uniform_buffer_standard_layout",
      "unrestricted_pointer_parameters"
    ]
  }
} as const

/**
 * The laptop's fonts, Ubuntu 26.04's default set: the families a canvas finds
 * and those `local()` finds, in the order the probe reads them, and each
 * family's width and each generic family's but `system-ui`, as the probe
 * measures them. Chrome draws `system-ui` in the desktop's interface font:
 * Ubuntu Sans on Ubuntu 26.04, under Wayland, and under XWayland once
 * GNOME's XSETTINGS daemon runs, which gives X11 programs that font; a
 * Chrome whose launch starts Xwayland before the daemon draws it in
 * fontconfig's `sans-serif`, Noto Sans.
 */
export const linuxFonts = {
  found: [
    "Arial",
    "Times New Roman",
    "DejaVu Sans",
    "Liberation Sans",
    "Noto Sans",
    "DejaVu Serif",
    "DejaVu Sans Mono",
    "Liberation Serif",
    "Liberation Mono",
    "Ubuntu",
    "Ubuntu Mono",
    "Ubuntu Sans",
    "Ubuntu Sans Mono",
    "Noto Serif",
    "Noto Sans Mono",
    "Noto Mono",
    "Noto Color Emoji",
    "Noto Sans CJK SC",
    "Noto Sans CJK JP",
    "Noto Serif CJK SC",
    "Noto Sans Arabic",
    "Noto Sans Hebrew",
    "Noto Sans Devanagari",
    "Noto Sans Thai",
    "Noto Sans Symbols",
    "Noto Sans Symbols2",
    "Noto Sans Math",
    "Droid Sans Fallback",
    "Nimbus Sans",
    "Nimbus Roman",
    "Nimbus Mono PS",
    "URW Bookman",
    "URW Gothic",
    "C059",
    "P052",
    "Z003",
    "D050000L"
  ],
  loaded: [
    "DejaVu Sans",
    "Liberation Sans",
    "DejaVu Serif",
    "DejaVu Sans Mono",
    "Liberation Serif",
    "Liberation Mono",
    "Ubuntu Condensed",
    "Noto Mono",
    "Noto Color Emoji",
    "Noto Sans CJK SC",
    "Noto Sans CJK JP",
    "Noto Serif CJK SC",
    "Droid Sans Fallback",
    "Nimbus Sans",
    "Nimbus Roman",
    "Nimbus Mono PS",
    "D050000L"
  ],
  widths: {
    "DejaVu Sans": 1040.953125,
    "DejaVu Serif": 1039.8515625,
    "DejaVu Sans Mono": 838.0546875,
    "Liberation Sans": 904.8515625,
    "Liberation Serif": 848.203125,
    "Liberation Mono": 835.3359375,
    "Ubuntu": 928.27386474609375,
    "Ubuntu Mono": 779.521484375,
    "Ubuntu Sans": 928.27386474609375,
    "Ubuntu Sans Mono": 779.521484375,
    "Noto Sans": 967.010009765625,
    "Noto Serif": 977.81005859375,
    "Noto Sans Mono": 835.20184326171875,
    "Noto Mono": 835.3359375,
    "Noto Color Emoji": 1292.203125,
    "Noto Sans CJK SC": 950.40203857421875,
    "Noto Sans CJK JP": 950.40203857421875,
    "Noto Serif CJK SC": 989.52197265625,
    "Noto Sans Arabic": 883.24371337890625,
    "Noto Sans Hebrew": 849.16314697265625,
    "Noto Sans Devanagari": 880.5078125,
    "Noto Sans Thai": 848.68316650390625,
    "Noto Sans Symbols": 961.052978515625,
    "Noto Sans Symbols2": 1166.540283203125,
    "Noto Sans Math": 967.010009765625,
    "Droid Sans Fallback": 848.765625,
    "Nimbus Sans": 904.7537841796875,
    "Nimbus Roman": 848.3056640625,
    "Nimbus Mono PS": 835.20184326171875,
    "URW Bookman": 999.3619384765625,
    "URW Gothic": 954.24200439453125,
    "C059": 936.14581298828125,
    "P052": 903.3616943359375,
    "Z003": 712.32135009765625,
    "D050000L": 1093.298095703125,
    "Arial": 904.8515625,
    "Times New Roman": 848.203125
  },
  genericWidths: {
    "serif": 848.203125,
    "sans-serif": 904.8515625,
    "monospace": 838.0546875,
    "cursive": 848.203125,
    "fantasy": 848.203125,
    "math": 848.203125,
    "emoji": 1292.203125,
    "fangsong": 848.203125,
    "ui-serif": 848.203125,
    "ui-sans-serif": 848.203125,
    "ui-monospace": 848.203125,
    "ui-rounded": 848.203125
  },
  /**
   * The width of each sample at 125%, which the fallback font for it gives:
   * scripts, mathematical symbols, other symbols, and a private-use
   * character no font has.
   */
  scripts: {
    "han": 128,
    "kana": 128,
    "hangul": 88.33,
    "arabic": 81.39,
    "hebrew": 77.16,
    "devanagari": 60.1,
    "thai": 48.23,
    "bengali": 73.51,
    "tamil": 89.7,
    "math": 71.96,
    "symbols": 118.06,
    "privateUse": 49.79
  },
  /** The probe's emoji, drawn in Noto Color Emoji. */
  emoji: {
    "width": 49.91,
    "colored": 1470
  }
} as const

/** A Linux font set's name, as a Persona's desktop names it. */
type LinuxFontSetName = PersonaLinuxDesktop["fontSet"]

/** What Chrome on Linux found in a font set: its families, those `local()` finds, their widths and the emoji. */
export interface LinuxFontSet {
  readonly found: ReadonlyArray<string>
  readonly loaded: ReadonlyArray<string>
  readonly widths: Readonly<Record<string, number>>
  readonly emoji: { readonly width: number; readonly colored: number }
}

/** What Chrome found in each font set measured, by the set's name. */
type LinuxFontSets = { readonly [Name in LinuxFontSetName]?: LinuxFontSet }

/**
 * The fonts of three other distributions' default sets, as Chrome 155 found
 * and measured them with the same probe, each on its own desktop: Ubuntu
 * 24.04's under GNOME 46, Linux Mint 22.3's under Cinnamon 6.6 and Debian
 * 13's under GNOME 48, each run headless in a container of the
 * distribution's default installation. Their generic families take Ubuntu
 * 26.04's widths. Debian's is the set less Symbola, which Debian installs and
 * Xrio Browser does not bundle, as Chrome measured it on Debian with Symbola
 * removed: every other family, width and script sample the probe reads stays
 * as with it. Chrome on Debian also finds Symbola, and draws in it the
 * characters only Symbola has, which a Session draws in another font or not
 * at all. Mint's is as an install from Mint 22.3's official image has it,
 * without language-selector-common, which Mint's installer removes; its
 * fontconfig rules change none of the families or widths here.
 */
const otherLinuxFontSets = {
  "ubuntu-24.04": {
    found: [
      "Arial",
      "Times New Roman",
      "DejaVu Sans",
      "Liberation Sans",
      "Noto Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Ubuntu",
      "Ubuntu Mono",
      "Ubuntu Sans",
      "Ubuntu Sans Mono",
      "Noto Serif",
      "Noto Sans Mono",
      "Noto Mono",
      "Noto Color Emoji",
      "Noto Sans CJK SC",
      "Noto Sans CJK JP",
      "Noto Serif CJK SC",
      "Noto Sans Arabic",
      "Noto Sans Hebrew",
      "Noto Sans Devanagari",
      "Noto Sans Thai",
      "Noto Sans Symbols",
      "Noto Sans Symbols2",
      "Noto Sans Math",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "URW Bookman",
      "URW Gothic",
      "C059",
      "P052",
      "Z003",
      "D050000L"
    ],
    loaded: [
      "DejaVu Sans",
      "Liberation Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Ubuntu Condensed",
      "Noto Mono",
      "Noto Color Emoji",
      "Noto Sans CJK SC",
      "Noto Sans CJK JP",
      "Noto Serif CJK SC",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "D050000L"
    ],
    widths: {
      "Arial": 904.8515625,
      "Times New Roman": 848.203125,
      "DejaVu Sans": 1040.953125,
      "Liberation Sans": 904.8515625,
      "Noto Sans": 967.010009765625,
      "DejaVu Serif": 1039.8515625,
      "DejaVu Sans Mono": 838.0546875,
      "Liberation Serif": 848.203125,
      "Liberation Mono": 835.3359375,
      "Ubuntu": 928.27386474609375,
      "Ubuntu Mono": 779.521484375,
      "Ubuntu Sans": 928.27386474609375,
      "Ubuntu Sans Mono": 779.521484375,
      "Noto Serif": 977.81005859375,
      "Noto Sans Mono": 835.20184326171875,
      "Noto Mono": 835.3359375,
      "Noto Color Emoji": 1292.203125,
      "Noto Sans CJK SC": 950.40203857421875,
      "Noto Sans CJK JP": 950.40203857421875,
      "Noto Serif CJK SC": 989.52197265625,
      "Noto Sans Arabic": 883.24371337890625,
      "Noto Sans Hebrew": 849.16314697265625,
      "Noto Sans Devanagari": 880.5078125,
      "Noto Sans Thai": 848.68316650390625,
      "Noto Sans Symbols": 961.052978515625,
      "Noto Sans Symbols2": 1166.540283203125,
      "Noto Sans Math": 967.010009765625,
      "Droid Sans Fallback": 848.765625,
      "Nimbus Sans": 904.7537841796875,
      "Nimbus Roman": 848.3056640625,
      "Nimbus Mono PS": 835.20184326171875,
      "URW Bookman": 999.3619384765625,
      "URW Gothic": 954.24200439453125,
      "C059": 936.14581298828125,
      "P052": 903.3616943359375,
      "Z003": 712.32135009765625,
      "D050000L": 1093.298095703125
    },
    emoji: {
      "width": 49.91,
      "colored": 1469
    }
  },
  "mint-22.3": {
    found: [
      "Arial",
      "Times New Roman",
      "DejaVu Sans",
      "Liberation Sans",
      "Noto Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Ubuntu",
      "Ubuntu Mono",
      "Ubuntu Sans",
      "Ubuntu Sans Mono",
      "Noto Serif",
      "Noto Sans Mono",
      "Noto Mono",
      "Noto Color Emoji",
      "Noto Sans CJK SC",
      "Noto Sans CJK JP",
      "Noto Serif CJK SC",
      "Noto Sans Arabic",
      "Noto Sans Hebrew",
      "Noto Sans Devanagari",
      "Noto Sans Thai",
      "Noto Sans Symbols",
      "Noto Sans Symbols2",
      "Noto Sans Math",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "URW Bookman",
      "URW Gothic",
      "C059",
      "P052",
      "Z003",
      "D050000L",
      "OpenSymbol"
    ],
    loaded: [
      "DejaVu Sans",
      "Liberation Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Ubuntu Condensed",
      "Noto Mono",
      "Noto Color Emoji",
      "Noto Sans CJK SC",
      "Noto Sans CJK JP",
      "Noto Serif CJK SC",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "D050000L",
      "OpenSymbol"
    ],
    widths: {
      "Arial": 904.8515625,
      "Times New Roman": 848.203125,
      "DejaVu Sans": 1040.953125,
      "Liberation Sans": 904.8515625,
      "Noto Sans": 967.010009765625,
      "DejaVu Serif": 1039.8515625,
      "DejaVu Sans Mono": 838.0546875,
      "Liberation Serif": 848.203125,
      "Liberation Mono": 835.3359375,
      "Ubuntu": 928.27386474609375,
      "Ubuntu Mono": 779.521484375,
      "Ubuntu Sans": 928.27386474609375,
      "Ubuntu Sans Mono": 779.521484375,
      "Noto Serif": 977.81005859375,
      "Noto Sans Mono": 835.20184326171875,
      "Noto Mono": 835.3359375,
      "Noto Color Emoji": 1292.203125,
      "Noto Sans CJK SC": 950.40203857421875,
      "Noto Sans CJK JP": 950.40203857421875,
      "Noto Serif CJK SC": 989.52197265625,
      "Noto Sans Arabic": 883.24371337890625,
      "Noto Sans Hebrew": 849.16314697265625,
      "Noto Sans Devanagari": 880.5078125,
      "Noto Sans Thai": 848.68316650390625,
      "Noto Sans Symbols": 961.052978515625,
      "Noto Sans Symbols2": 1166.540283203125,
      "Noto Sans Math": 967.010009765625,
      "Droid Sans Fallback": 848.765625,
      "Nimbus Sans": 904.7537841796875,
      "Nimbus Roman": 848.3056640625,
      "Nimbus Mono PS": 835.20184326171875,
      "URW Bookman": 999.3619384765625,
      "URW Gothic": 954.24200439453125,
      "C059": 936.14581298828125,
      "P052": 903.3616943359375,
      "Z003": 712.32135009765625,
      "D050000L": 1093.298095703125,
      "OpenSymbol": 862.875
    },
    emoji: {
      "width": 49.91,
      "colored": 1469
    }
  },
  "debian-13-gnome": {
    found: [
      "Arial",
      "Times New Roman",
      "DejaVu Sans",
      "Liberation Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Cantarell",
      "Noto Sans Mono",
      "Noto Mono",
      "Noto Color Emoji",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "URW Bookman",
      "URW Gothic",
      "C059",
      "P052",
      "Z003",
      "D050000L",
      "OpenSymbol"
    ],
    loaded: [
      "DejaVu Sans",
      "Liberation Sans",
      "DejaVu Serif",
      "DejaVu Sans Mono",
      "Liberation Serif",
      "Liberation Mono",
      "Noto Mono",
      "Noto Color Emoji",
      "Droid Sans Fallback",
      "Nimbus Sans",
      "Nimbus Roman",
      "Nimbus Mono PS",
      "D050000L",
      "OpenSymbol"
    ],
    widths: {
      "Arial": 904.8515625,
      "Times New Roman": 848.203125,
      "DejaVu Sans": 1040.953125,
      "Liberation Sans": 904.8515625,
      "DejaVu Serif": 1039.8515625,
      "DejaVu Sans Mono": 838.0546875,
      "Liberation Serif": 848.203125,
      "Liberation Mono": 835.3359375,
      "Cantarell": 940.89794921875,
      "Noto Sans Mono": 835.20184326171875,
      "Noto Mono": 835.3359375,
      "Noto Color Emoji": 1292.203125,
      "Droid Sans Fallback": 848.765625,
      "Nimbus Sans": 904.7537841796875,
      "Nimbus Roman": 848.3056640625,
      "Nimbus Mono PS": 835.20184326171875,
      "URW Bookman": 999.3619384765625,
      "URW Gothic": 954.24200439453125,
      "C059": 936.14581298828125,
      "P052": 903.3616943359375,
      "Z003": 712.32135009765625,
      "D050000L": 1093.298095703125,
      "OpenSymbol": 862.875
    },
    emoji: {
      "width": 49.91,
      "colored": 1469
    }
  }
} as const satisfies LinuxFontSets

/** Each font set a Linux acceptance Session names, as Chrome found it. */
export const linuxFontSets: LinuxFontSets = {
  "ubuntu-26.04": linuxFonts,
  ...otherLinuxFontSets
}

/** The font set a Linux Session names; a set measured on no desktop is a test error. */
export const linuxFontSetFor = (fontSet: LinuxFontSetName): LinuxFontSet =>
  linuxFontSets[fontSet] ?? assert.fail(`no desktop measured the font set ${fontSet}`)

/**
 * The width of each script's sample at a scale of 1 on the desktops with
 * those sets. Ubuntu 24.04 keeps language-selector-common, whose fontconfig
 * rules put Noto first. Mint 22.3's installer removes it, so Mint draws Arabic
 * in DejaVu Sans and Han and Kana in Droid Sans Fallback, as Debian 13 does,
 * and gives every other sample Ubuntu 24.04's width. Debian 13 has no Noto
 * font for most scripts.
 */
const linuxScripts = {
  ubuntu2404: {
    "han": 128.02,
    "kana": 128.02,
    "hangul": 88.33,
    "arabic": 81.39,
    "hebrew": 77.16,
    "devanagari": 60.11,
    "thai": 48.23,
    "bengali": 73.52,
    "tamil": 89.7,
    "math": 71.95,
    "symbols": 118.06,
    "privateUse": 49.78
  },
  mint: {
    "han": 128,
    "kana": 128,
    "hangul": 88.33,
    "arabic": 87.45,
    "hebrew": 77.16,
    "devanagari": 60.11,
    "thai": 48.23,
    "bengali": 73.52,
    "tamil": 89.7,
    "math": 71.95,
    "symbols": 118.06,
    "privateUse": 49.78
  },
  debian: {
    "han": 128,
    "kana": 128,
    "hangul": 74.67,
    "arabic": 87.45,
    "hebrew": 77.16,
    "devanagari": 149.34,
    "thai": 74.67,
    "bengali": 124.45,
    "tamil": 124.45,
    "math": 71.95,
    "symbols": 118.06,
    "privateUse": 49.78
  }
} as const

/** The 48 keys of the US layout's map, as `navigator.keyboard` gives it under Wayland and X11 alike. */
export const usKeyboardLayout: ReadonlyArray<readonly [string, string]> = [
  ["Backquote", "`"],
  ["Backslash", "\\"],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Comma", ","],
  ...Array.from({ length: 10 }, (_, digit) => [`Digit${digit}`, String(digit)] as const),
  ["Equal", "="],
  ["IntlBackslash", "<"],
  ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => [`Key${letter}`, letter.toLowerCase()] as const),
  ["Minus", "-"],
  ["Period", "."],
  ["Quote", "'"],
  ["Semicolon", ";"],
  ["Slash", "/"]
]

/**
 * The system colors, in each color scheme, of the laptop's Yaru theme with
 * its orange accent, of the Plasma machine's Breeze theme, and of the themes
 * of the four desktops with their own font sets: Chromium's for every keyword
 * but the theme's selected item, and the selected item's background, made
 * translucent over white, as an OffscreenCanvas's `Highlight`. Chrome takes
 * Yaru's selection differently by display server: under Wayland a light
 * orange with black text, under X11 the accent itself with white, as Ubuntu
 * 24.04's GNOME on Xorg gave and the laptop's XWayland did too. Mint-Y-Aqua
 * is Mint 22.3's, under Cinnamon, and Adwaita Debian 13's, under GNOME 48 on
 * Wayland. From Chromium 159, a canvas and an OffscreenCanvas take
 * `AccentColor` and `AccentColorText` too, as Chrome's default accent and
 * white, which Chrome for Testing 159 reads; earlier versions refused them.
 */
const linuxThemeColors = {
  yaru: {
    "schemes": {
      "light": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(249, 204, 188)",
          "SelectedItemText": "rgb(0, 0, 0)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#f9ccbc",
          "SelectedItemText": "#000000",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      },
      "dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(255, 255, 255)",
          "ButtonFace": "rgb(107, 107, 107)",
          "ButtonText": "rgb(255, 255, 255)",
          "Canvas": "rgb(18, 18, 18)",
          "CanvasText": "rgb(255, 255, 255)",
          "Field": "rgb(59, 59, 59)",
          "FieldText": "rgb(255, 255, 255)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(158, 158, 255)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(153, 200, 255)",
          "SelectedItemText": "rgb(59, 59, 59)",
          "VisitedText": "rgb(208, 173, 240)",
          "ActiveBorder": "rgb(255, 255, 255)",
          "ActiveCaption": "rgb(18, 18, 18)",
          "AppWorkspace": "rgb(18, 18, 18)",
          "Background": "rgb(18, 18, 18)",
          "ButtonHighlight": "rgb(107, 107, 107)",
          "ButtonShadow": "rgb(107, 107, 107)",
          "CaptionText": "rgb(255, 255, 255)",
          "InactiveBorder": "rgb(255, 255, 255)",
          "InactiveCaption": "rgb(18, 18, 18)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(18, 18, 18)",
          "InfoText": "rgb(255, 255, 255)",
          "Menu": "rgb(18, 18, 18)",
          "MenuText": "rgb(255, 255, 255)",
          "Scrollbar": "rgb(18, 18, 18)",
          "ThreeDDarkShadow": "rgb(255, 255, 255)",
          "ThreeDFace": "rgb(107, 107, 107)",
          "ThreeDHighlight": "rgb(255, 255, 255)",
          "ThreeDLightShadow": "rgb(255, 255, 255)",
          "ThreeDShadow": "rgb(255, 255, 255)",
          "Window": "rgb(18, 18, 18)",
          "WindowFrame": "rgb(255, 255, 255)",
          "WindowText": "rgb(255, 255, 255)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#ffffff",
          "ButtonFace": "#6b6b6b",
          "ButtonText": "#ffffff",
          "Canvas": "#121212",
          "CanvasText": "#ffffff",
          "Field": "#3b3b3b",
          "FieldText": "#ffffff",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#9e9eff",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#99c8ff",
          "SelectedItemText": "#3b3b3b",
          "VisitedText": "#d0adf0",
          "ActiveBorder": "#ffffff",
          "ActiveCaption": "#121212",
          "AppWorkspace": "#121212",
          "Background": "#121212",
          "ButtonHighlight": "#6b6b6b",
          "ButtonShadow": "#6b6b6b",
          "CaptionText": "#ffffff",
          "InactiveBorder": "#ffffff",
          "InactiveCaption": "#121212",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#121212",
          "InfoText": "#ffffff",
          "Menu": "#121212",
          "MenuText": "#ffffff",
          "Scrollbar": "#121212",
          "ThreeDDarkShadow": "#ffffff",
          "ThreeDFace": "#6b6b6b",
          "ThreeDHighlight": "#ffffff",
          "ThreeDLightShadow": "#ffffff",
          "ThreeDShadow": "#ffffff",
          "Window": "#121212",
          "WindowFrame": "#ffffff",
          "WindowText": "#ffffff"
        },
        "controls": {
          "select": "rgb(107, 107, 107)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(107, 107, 107)"
        }
      },
      "light dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(249, 204, 188)",
          "SelectedItemText": "rgb(0, 0, 0)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#f9ccbc",
          "SelectedItemText": "#000000",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      }
    },
    "offscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(244, 170, 143, 0.6)",
      "HighlightText": "#000000",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#f9ccbc",
      "SelectedItemText": "#000000",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    },
    "workerOffscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(244, 170, 143, 0.6)",
      "HighlightText": "#000000",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#f9ccbc",
      "SelectedItemText": "#000000",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    }
  },
  breeze: {
    "schemes": {
      "light": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(61, 174, 233)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#3daee9",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      },
      "dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(255, 255, 255)",
          "ButtonFace": "rgb(107, 107, 107)",
          "ButtonText": "rgb(255, 255, 255)",
          "Canvas": "rgb(18, 18, 18)",
          "CanvasText": "rgb(255, 255, 255)",
          "Field": "rgb(59, 59, 59)",
          "FieldText": "rgb(255, 255, 255)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(158, 158, 255)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(153, 200, 255)",
          "SelectedItemText": "rgb(59, 59, 59)",
          "VisitedText": "rgb(208, 173, 240)",
          "ActiveBorder": "rgb(255, 255, 255)",
          "ActiveCaption": "rgb(18, 18, 18)",
          "AppWorkspace": "rgb(18, 18, 18)",
          "Background": "rgb(18, 18, 18)",
          "ButtonHighlight": "rgb(107, 107, 107)",
          "ButtonShadow": "rgb(107, 107, 107)",
          "CaptionText": "rgb(255, 255, 255)",
          "InactiveBorder": "rgb(255, 255, 255)",
          "InactiveCaption": "rgb(18, 18, 18)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(18, 18, 18)",
          "InfoText": "rgb(255, 255, 255)",
          "Menu": "rgb(18, 18, 18)",
          "MenuText": "rgb(255, 255, 255)",
          "Scrollbar": "rgb(18, 18, 18)",
          "ThreeDDarkShadow": "rgb(255, 255, 255)",
          "ThreeDFace": "rgb(107, 107, 107)",
          "ThreeDHighlight": "rgb(255, 255, 255)",
          "ThreeDLightShadow": "rgb(255, 255, 255)",
          "ThreeDShadow": "rgb(255, 255, 255)",
          "Window": "rgb(18, 18, 18)",
          "WindowFrame": "rgb(255, 255, 255)",
          "WindowText": "rgb(255, 255, 255)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#ffffff",
          "ButtonFace": "#6b6b6b",
          "ButtonText": "#ffffff",
          "Canvas": "#121212",
          "CanvasText": "#ffffff",
          "Field": "#3b3b3b",
          "FieldText": "#ffffff",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#9e9eff",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#99c8ff",
          "SelectedItemText": "#3b3b3b",
          "VisitedText": "#d0adf0",
          "ActiveBorder": "#ffffff",
          "ActiveCaption": "#121212",
          "AppWorkspace": "#121212",
          "Background": "#121212",
          "ButtonHighlight": "#6b6b6b",
          "ButtonShadow": "#6b6b6b",
          "CaptionText": "#ffffff",
          "InactiveBorder": "#ffffff",
          "InactiveCaption": "#121212",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#121212",
          "InfoText": "#ffffff",
          "Menu": "#121212",
          "MenuText": "#ffffff",
          "Scrollbar": "#121212",
          "ThreeDDarkShadow": "#ffffff",
          "ThreeDFace": "#6b6b6b",
          "ThreeDHighlight": "#ffffff",
          "ThreeDLightShadow": "#ffffff",
          "ThreeDShadow": "#ffffff",
          "Window": "#121212",
          "WindowFrame": "#ffffff",
          "WindowText": "#ffffff"
        },
        "controls": {
          "select": "rgb(107, 107, 107)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(107, 107, 107)"
        }
      },
      "light dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(61, 174, 233)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#3daee9",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      }
    },
    "offscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(12, 153, 227, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#3daee9",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    },
    "workerOffscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(12, 153, 227, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#3daee9",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    }
  },
  yaruX11: {
    "schemes": {
      "light": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(233, 84, 32)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#e95420",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      },
      "dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(255, 255, 255)",
          "ButtonFace": "rgb(107, 107, 107)",
          "ButtonText": "rgb(255, 255, 255)",
          "Canvas": "rgb(18, 18, 18)",
          "CanvasText": "rgb(255, 255, 255)",
          "Field": "rgb(59, 59, 59)",
          "FieldText": "rgb(255, 255, 255)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(158, 158, 255)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(153, 200, 255)",
          "SelectedItemText": "rgb(59, 59, 59)",
          "VisitedText": "rgb(208, 173, 240)",
          "ActiveBorder": "rgb(255, 255, 255)",
          "ActiveCaption": "rgb(18, 18, 18)",
          "AppWorkspace": "rgb(18, 18, 18)",
          "Background": "rgb(18, 18, 18)",
          "ButtonHighlight": "rgb(107, 107, 107)",
          "ButtonShadow": "rgb(107, 107, 107)",
          "CaptionText": "rgb(255, 255, 255)",
          "InactiveBorder": "rgb(255, 255, 255)",
          "InactiveCaption": "rgb(18, 18, 18)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(18, 18, 18)",
          "InfoText": "rgb(255, 255, 255)",
          "Menu": "rgb(18, 18, 18)",
          "MenuText": "rgb(255, 255, 255)",
          "Scrollbar": "rgb(18, 18, 18)",
          "ThreeDDarkShadow": "rgb(255, 255, 255)",
          "ThreeDFace": "rgb(107, 107, 107)",
          "ThreeDHighlight": "rgb(255, 255, 255)",
          "ThreeDLightShadow": "rgb(255, 255, 255)",
          "ThreeDShadow": "rgb(255, 255, 255)",
          "Window": "rgb(18, 18, 18)",
          "WindowFrame": "rgb(255, 255, 255)",
          "WindowText": "rgb(255, 255, 255)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#ffffff",
          "ButtonFace": "#6b6b6b",
          "ButtonText": "#ffffff",
          "Canvas": "#121212",
          "CanvasText": "#ffffff",
          "Field": "#3b3b3b",
          "FieldText": "#ffffff",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#9e9eff",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#99c8ff",
          "SelectedItemText": "#3b3b3b",
          "VisitedText": "#d0adf0",
          "ActiveBorder": "#ffffff",
          "ActiveCaption": "#121212",
          "AppWorkspace": "#121212",
          "Background": "#121212",
          "ButtonHighlight": "#6b6b6b",
          "ButtonShadow": "#6b6b6b",
          "CaptionText": "#ffffff",
          "InactiveBorder": "#ffffff",
          "InactiveCaption": "#121212",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#121212",
          "InfoText": "#ffffff",
          "Menu": "#121212",
          "MenuText": "#ffffff",
          "Scrollbar": "#121212",
          "ThreeDDarkShadow": "#ffffff",
          "ThreeDFace": "#6b6b6b",
          "ThreeDHighlight": "#ffffff",
          "ThreeDLightShadow": "#ffffff",
          "ThreeDShadow": "#ffffff",
          "Window": "#121212",
          "WindowFrame": "#ffffff",
          "WindowText": "#ffffff"
        },
        "controls": {
          "select": "rgb(107, 107, 107)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(107, 107, 107)"
        }
      },
      "light dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(233, 84, 32)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#e95420",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      }
    },
    "offscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(227, 41, 0, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#e95420",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    },
    "workerOffscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(227, 41, 0, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#e95420",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    }
  },
  mintYAqua: {
    "schemes": {
      "light": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(31, 158, 222)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#1f9ede",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      },
      "dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(255, 255, 255)",
          "ButtonFace": "rgb(107, 107, 107)",
          "ButtonText": "rgb(255, 255, 255)",
          "Canvas": "rgb(18, 18, 18)",
          "CanvasText": "rgb(255, 255, 255)",
          "Field": "rgb(59, 59, 59)",
          "FieldText": "rgb(255, 255, 255)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(158, 158, 255)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(153, 200, 255)",
          "SelectedItemText": "rgb(59, 59, 59)",
          "VisitedText": "rgb(208, 173, 240)",
          "ActiveBorder": "rgb(255, 255, 255)",
          "ActiveCaption": "rgb(18, 18, 18)",
          "AppWorkspace": "rgb(18, 18, 18)",
          "Background": "rgb(18, 18, 18)",
          "ButtonHighlight": "rgb(107, 107, 107)",
          "ButtonShadow": "rgb(107, 107, 107)",
          "CaptionText": "rgb(255, 255, 255)",
          "InactiveBorder": "rgb(255, 255, 255)",
          "InactiveCaption": "rgb(18, 18, 18)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(18, 18, 18)",
          "InfoText": "rgb(255, 255, 255)",
          "Menu": "rgb(18, 18, 18)",
          "MenuText": "rgb(255, 255, 255)",
          "Scrollbar": "rgb(18, 18, 18)",
          "ThreeDDarkShadow": "rgb(255, 255, 255)",
          "ThreeDFace": "rgb(107, 107, 107)",
          "ThreeDHighlight": "rgb(255, 255, 255)",
          "ThreeDLightShadow": "rgb(255, 255, 255)",
          "ThreeDShadow": "rgb(255, 255, 255)",
          "Window": "rgb(18, 18, 18)",
          "WindowFrame": "rgb(255, 255, 255)",
          "WindowText": "rgb(255, 255, 255)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#ffffff",
          "ButtonFace": "#6b6b6b",
          "ButtonText": "#ffffff",
          "Canvas": "#121212",
          "CanvasText": "#ffffff",
          "Field": "#3b3b3b",
          "FieldText": "#ffffff",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#9e9eff",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#99c8ff",
          "SelectedItemText": "#3b3b3b",
          "VisitedText": "#d0adf0",
          "ActiveBorder": "#ffffff",
          "ActiveCaption": "#121212",
          "AppWorkspace": "#121212",
          "Background": "#121212",
          "ButtonHighlight": "#6b6b6b",
          "ButtonShadow": "#6b6b6b",
          "CaptionText": "#ffffff",
          "InactiveBorder": "#ffffff",
          "InactiveCaption": "#121212",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#121212",
          "InfoText": "#ffffff",
          "Menu": "#121212",
          "MenuText": "#ffffff",
          "Scrollbar": "#121212",
          "ThreeDDarkShadow": "#ffffff",
          "ThreeDFace": "#6b6b6b",
          "ThreeDHighlight": "#ffffff",
          "ThreeDLightShadow": "#ffffff",
          "ThreeDShadow": "#ffffff",
          "Window": "#121212",
          "WindowFrame": "#ffffff",
          "WindowText": "#ffffff"
        },
        "controls": {
          "select": "rgb(107, 107, 107)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(107, 107, 107)"
        }
      },
      "light dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(31, 158, 222)",
          "SelectedItemText": "rgb(255, 255, 255)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#1f9ede",
          "SelectedItemText": "#ffffff",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      }
    },
    "offscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(0, 133, 213, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#1f9ede",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    },
    "workerOffscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(0, 133, 213, 0.8)",
      "HighlightText": "#ffffff",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#1f9ede",
      "SelectedItemText": "#ffffff",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    }
  },
  adwaita: {
    "schemes": {
      "light": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(194, 218, 247)",
          "SelectedItemText": "rgb(0, 0, 0)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#c2daf7",
          "SelectedItemText": "#000000",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      },
      "dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(255, 255, 255)",
          "ButtonFace": "rgb(107, 107, 107)",
          "ButtonText": "rgb(255, 255, 255)",
          "Canvas": "rgb(18, 18, 18)",
          "CanvasText": "rgb(255, 255, 255)",
          "Field": "rgb(59, 59, 59)",
          "FieldText": "rgb(255, 255, 255)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(158, 158, 255)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(153, 200, 255)",
          "SelectedItemText": "rgb(59, 59, 59)",
          "VisitedText": "rgb(208, 173, 240)",
          "ActiveBorder": "rgb(255, 255, 255)",
          "ActiveCaption": "rgb(18, 18, 18)",
          "AppWorkspace": "rgb(18, 18, 18)",
          "Background": "rgb(18, 18, 18)",
          "ButtonHighlight": "rgb(107, 107, 107)",
          "ButtonShadow": "rgb(107, 107, 107)",
          "CaptionText": "rgb(255, 255, 255)",
          "InactiveBorder": "rgb(255, 255, 255)",
          "InactiveCaption": "rgb(18, 18, 18)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(18, 18, 18)",
          "InfoText": "rgb(255, 255, 255)",
          "Menu": "rgb(18, 18, 18)",
          "MenuText": "rgb(255, 255, 255)",
          "Scrollbar": "rgb(18, 18, 18)",
          "ThreeDDarkShadow": "rgb(255, 255, 255)",
          "ThreeDFace": "rgb(107, 107, 107)",
          "ThreeDHighlight": "rgb(255, 255, 255)",
          "ThreeDLightShadow": "rgb(255, 255, 255)",
          "ThreeDShadow": "rgb(255, 255, 255)",
          "Window": "rgb(18, 18, 18)",
          "WindowFrame": "rgb(255, 255, 255)",
          "WindowText": "rgb(255, 255, 255)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#ffffff",
          "ButtonFace": "#6b6b6b",
          "ButtonText": "#ffffff",
          "Canvas": "#121212",
          "CanvasText": "#ffffff",
          "Field": "#3b3b3b",
          "FieldText": "#ffffff",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#9e9eff",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#99c8ff",
          "SelectedItemText": "#3b3b3b",
          "VisitedText": "#d0adf0",
          "ActiveBorder": "#ffffff",
          "ActiveCaption": "#121212",
          "AppWorkspace": "#121212",
          "Background": "#121212",
          "ButtonHighlight": "#6b6b6b",
          "ButtonShadow": "#6b6b6b",
          "CaptionText": "#ffffff",
          "InactiveBorder": "#ffffff",
          "InactiveCaption": "#121212",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#121212",
          "InfoText": "#ffffff",
          "Menu": "#121212",
          "MenuText": "#ffffff",
          "Scrollbar": "#121212",
          "ThreeDDarkShadow": "#ffffff",
          "ThreeDFace": "#6b6b6b",
          "ThreeDHighlight": "#ffffff",
          "ThreeDLightShadow": "#ffffff",
          "ThreeDShadow": "#ffffff",
          "Window": "#121212",
          "WindowFrame": "#ffffff",
          "WindowText": "#ffffff"
        },
        "controls": {
          "select": "rgb(107, 107, 107)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(107, 107, 107)"
        }
      },
      "light dark": {
        "keywords": {
          "AccentColor": "rgb(0, 117, 255)",
          "AccentColorText": "rgb(255, 255, 255)",
          "ActiveText": "rgb(255, 0, 0)",
          "ButtonBorder": "rgb(0, 0, 0)",
          "ButtonFace": "rgb(239, 239, 239)",
          "ButtonText": "rgb(0, 0, 0)",
          "Canvas": "rgb(255, 255, 255)",
          "CanvasText": "rgb(0, 0, 0)",
          "Field": "rgb(255, 255, 255)",
          "FieldText": "rgb(0, 0, 0)",
          "GrayText": "rgb(128, 128, 128)",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "rgb(255, 255, 255)",
          "LinkText": "rgb(0, 0, 238)",
          "Mark": "rgb(255, 255, 0)",
          "MarkText": "rgb(0, 0, 0)",
          "SelectedItem": "rgb(194, 218, 247)",
          "SelectedItemText": "rgb(0, 0, 0)",
          "VisitedText": "rgb(85, 26, 139)",
          "ActiveBorder": "rgb(0, 0, 0)",
          "ActiveCaption": "rgb(255, 255, 255)",
          "AppWorkspace": "rgb(255, 255, 255)",
          "Background": "rgb(255, 255, 255)",
          "ButtonHighlight": "rgb(239, 239, 239)",
          "ButtonShadow": "rgb(239, 239, 239)",
          "CaptionText": "rgb(0, 0, 0)",
          "InactiveBorder": "rgb(0, 0, 0)",
          "InactiveCaption": "rgb(255, 255, 255)",
          "InactiveCaptionText": "rgb(128, 128, 128)",
          "InfoBackground": "rgb(255, 255, 255)",
          "InfoText": "rgb(0, 0, 0)",
          "Menu": "rgb(255, 255, 255)",
          "MenuText": "rgb(0, 0, 0)",
          "Scrollbar": "rgb(255, 255, 255)",
          "ThreeDDarkShadow": "rgb(0, 0, 0)",
          "ThreeDFace": "rgb(239, 239, 239)",
          "ThreeDHighlight": "rgb(0, 0, 0)",
          "ThreeDLightShadow": "rgb(0, 0, 0)",
          "ThreeDShadow": "rgb(0, 0, 0)",
          "Window": "rgb(255, 255, 255)",
          "WindowFrame": "rgb(0, 0, 0)",
          "WindowText": "rgb(0, 0, 0)"
        },
        "canvas": {
          "AccentColor": "#0075ff",
          "AccentColorText": "#ffffff",
          "ActiveText": "#ff0000",
          "ButtonBorder": "#000000",
          "ButtonFace": "#efefef",
          "ButtonText": "#000000",
          "Canvas": "#ffffff",
          "CanvasText": "#000000",
          "Field": "#ffffff",
          "FieldText": "#000000",
          "GrayText": "#808080",
          "Highlight": "rgba(0, 65, 198, 0.8)",
          "HighlightText": "#ffffff",
          "LinkText": "#0000ee",
          "Mark": "#ffff00",
          "MarkText": "#000000",
          "SelectedItem": "#c2daf7",
          "SelectedItemText": "#000000",
          "VisitedText": "#551a8b",
          "ActiveBorder": "#000000",
          "ActiveCaption": "#ffffff",
          "AppWorkspace": "#ffffff",
          "Background": "#ffffff",
          "ButtonHighlight": "#efefef",
          "ButtonShadow": "#efefef",
          "CaptionText": "#000000",
          "InactiveBorder": "#000000",
          "InactiveCaption": "#ffffff",
          "InactiveCaptionText": "#808080",
          "InfoBackground": "#ffffff",
          "InfoText": "#000000",
          "Menu": "#ffffff",
          "MenuText": "#000000",
          "Scrollbar": "#ffffff",
          "ThreeDDarkShadow": "#000000",
          "ThreeDFace": "#efefef",
          "ThreeDHighlight": "#000000",
          "ThreeDLightShadow": "#000000",
          "ThreeDShadow": "#000000",
          "Window": "#ffffff",
          "WindowFrame": "#000000",
          "WindowText": "#000000"
        },
        "controls": {
          "select": "rgb(239, 239, 239)",
          "range": "rgb(157, 150, 142)",
          "button": "rgb(239, 239, 239)"
        }
      }
    },
    "offscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(153, 193, 241, 0.6)",
      "HighlightText": "#000000",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#c2daf7",
      "SelectedItemText": "#000000",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    },
    "workerOffscreenCanvas": {
      "AccentColor": "#0075ff",
      "AccentColorText": "#ffffff",
      "ActiveText": "#ff0000",
      "ButtonBorder": "#767676",
      "ButtonFace": "#efefef",
      "ButtonText": "#000000",
      "Canvas": "#ffffff",
      "CanvasText": "#000000",
      "Field": "#ffffff",
      "FieldText": "#000000",
      "GrayText": "#808080",
      "Highlight": "rgba(153, 193, 241, 0.6)",
      "HighlightText": "#000000",
      "LinkText": "#0000ee",
      "Mark": "#ffff00",
      "MarkText": "#000000",
      "SelectedItem": "#c2daf7",
      "SelectedItemText": "#000000",
      "VisitedText": "#551a8b",
      "ActiveBorder": "#767676",
      "ActiveCaption": "#ffffff",
      "AppWorkspace": "#ffffff",
      "Background": "#ffffff",
      "ButtonHighlight": "#efefef",
      "ButtonShadow": "#efefef",
      "CaptionText": "#000000",
      "InactiveBorder": "#767676",
      "InactiveCaption": "#ffffff",
      "InactiveCaptionText": "#808080",
      "InfoBackground": "#ffffff",
      "InfoText": "#000000",
      "Menu": "#ffffff",
      "MenuText": "#000000",
      "Scrollbar": "#ffffff",
      "ThreeDDarkShadow": "#767676",
      "ThreeDFace": "#efefef",
      "ThreeDHighlight": "#767676",
      "ThreeDLightShadow": "#767676",
      "ThreeDShadow": "#767676",
      "Window": "#ffffff",
      "WindowFrame": "#767676",
      "WindowText": "#000000"
    }
  }
} as const

/**
 * Web Audio on PipeWire at 48,000 Hz: each latency hint's `baseLatency`,
 * from the 512 frames Chrome asks PulseAudio for (interactive), 10 ms
 * (balanced) and 20 ms rounded up to a power of two (playback), and a
 * context's at its own sample rate. Offline rendering that does not depend
 * on the device's C library, which the two desktops' differed in.
 */
export const linuxSound = {
  baseLatency: {
    "interactive": 0.010666666666666666,
    "balanced": 0.01,
    "playback": 0.021333333333333333,
    "rate 44100": 0.010680272108843538,
    "rate 96000": 0.010666666666666666
  },
  offline: {
    "compressorSum": 124.04347776696522,
    "compressorHash": "0d6f33df90bb7c70e12339d9c128f988eee40e58e1c53912b0df4445f927e95e",
    "analyserSamplesHash": "6ec89cdfdad76848bfd5cdfa99c71bbfc5d116e9561aba1b124273cf2c07b4c9"
  }
} as const

/**
 * Chrome on Linux's answer for each media type, in a window; a worker
 * answers the same but `decodingInfo`, from a fresh decode history. Chrome on
 * Linux decodes and encodes nothing in hardware.
 */
export const linuxMedia = {
  window: {
    "canPlayType": {
      "video/mp4; codecs=\"avc1.42E01E\"": "probably",
      "video/mp4; codecs=\"avc1.4D401F\"": "probably",
      "video/mp4; codecs=\"avc1.640028\"": "probably",
      "video/mp4; codecs=\"avc1.640033\"": "probably",
      "video/mp4; codecs=\"hvc1.1.6.L93.B0\"": "",
      "video/mp4; codecs=\"hev1.1.6.L93.B0\"": "",
      "video/mp4; codecs=\"hvc1.2.4.L153.B0\"": "",
      "video/mp4; codecs=\"av01.0.08M.08\"": "probably",
      "video/mp4; codecs=\"av01.0.13M.10\"": "probably",
      "video/mp4; codecs=\"vp09.00.51.08\"": "probably",
      "video/webm; codecs=\"vp8\"": "probably",
      "video/webm; codecs=\"vp9\"": "probably",
      "video/webm; codecs=\"vp09.02.51.10\"": "probably",
      "video/webm; codecs=\"av01.0.08M.08\"": "probably",
      "video/ogg; codecs=\"theora\"": "",
      "video/mp4; codecs=\"dvh1.05.06\"": "",
      "video/x-matroska; codecs=\"avc1.42E01E\"": "probably",
      "application/vnd.apple.mpegurl": "maybe",
      "audio/mp4; codecs=\"mp4a.40.2\"": "probably",
      "audio/mp4; codecs=\"mp4a.40.5\"": "probably",
      "audio/mp4; codecs=\"mp4a.40.29\"": "probably",
      "audio/mp4; codecs=\"mp4a.40.42\"": "",
      "audio/mp4; codecs=\"ac-3\"": "",
      "audio/mp4; codecs=\"ec-3\"": "",
      "audio/mp4; codecs=\"opus\"": "probably",
      "audio/mp4; codecs=\"flac\"": "probably",
      "audio/webm; codecs=\"opus\"": "probably",
      "audio/webm; codecs=\"vorbis\"": "probably",
      "audio/ogg; codecs=\"opus\"": "probably",
      "audio/ogg; codecs=\"vorbis\"": "probably",
      "audio/ogg; codecs=\"flac\"": "probably",
      "audio/mpeg": "probably",
      "audio/flac": "probably",
      "audio/wav; codecs=\"1\"": "probably",
      "audio/aac": "probably",
      "audio/x-m4a": "maybe"
    },
    "isTypeSupported": {
      "video/mp4; codecs=\"avc1.42E01E\"": true,
      "video/mp4; codecs=\"avc1.4D401F\"": true,
      "video/mp4; codecs=\"avc1.640028\"": true,
      "video/mp4; codecs=\"avc1.640033\"": true,
      "video/mp4; codecs=\"hvc1.1.6.L93.B0\"": false,
      "video/mp4; codecs=\"hev1.1.6.L93.B0\"": false,
      "video/mp4; codecs=\"hvc1.2.4.L153.B0\"": false,
      "video/mp4; codecs=\"av01.0.08M.08\"": true,
      "video/mp4; codecs=\"av01.0.13M.10\"": true,
      "video/mp4; codecs=\"vp09.00.51.08\"": true,
      "video/webm; codecs=\"vp8\"": true,
      "video/webm; codecs=\"vp9\"": true,
      "video/webm; codecs=\"vp09.02.51.10\"": true,
      "video/webm; codecs=\"av01.0.08M.08\"": true,
      "video/ogg; codecs=\"theora\"": false,
      "video/mp4; codecs=\"dvh1.05.06\"": false,
      "video/x-matroska; codecs=\"avc1.42E01E\"": false,
      "application/vnd.apple.mpegurl": false,
      "audio/mp4; codecs=\"mp4a.40.2\"": true,
      "audio/mp4; codecs=\"mp4a.40.5\"": true,
      "audio/mp4; codecs=\"mp4a.40.29\"": true,
      "audio/mp4; codecs=\"mp4a.40.42\"": false,
      "audio/mp4; codecs=\"ac-3\"": false,
      "audio/mp4; codecs=\"ec-3\"": false,
      "audio/mp4; codecs=\"opus\"": true,
      "audio/mp4; codecs=\"flac\"": true,
      "audio/webm; codecs=\"opus\"": true,
      "audio/webm; codecs=\"vorbis\"": true,
      "audio/ogg; codecs=\"opus\"": false,
      "audio/ogg; codecs=\"vorbis\"": false,
      "audio/ogg; codecs=\"flac\"": false,
      "audio/mpeg": true,
      "audio/flac": false,
      "audio/wav; codecs=\"1\"": false,
      "audio/aac": true,
      "audio/x-m4a": false
    },
    "decodingInfo": {
      "h264-baseline 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-baseline 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-baseline 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-baseline 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-main 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-main 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-main 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-main 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-high 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-high 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-high 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "h264-high 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile0 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile0 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile0 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile0 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile2 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile2 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile2 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "vp9-profile2 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main-10 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main-10 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main-10 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-main-10 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-high 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-high 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-high 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-high 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-professional 1920x1080": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-professional 3840x2160": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-professional 7680x4320": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "av1-professional 8192x8192": {
        "supported": true,
        "smooth": true,
        "powerEfficient": false
      },
      "hevc-main 1920x1080": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main 3840x2160": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main 7680x4320": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main 8192x8192": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main10 1920x1080": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main10 3840x2160": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main10 7680x4320": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main10 8192x8192": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-rext 1920x1080": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-rext 3840x2160": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-rext 7680x4320": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-rext 8192x8192": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main-still 1920x1080": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main-still 3840x2160": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main-still 7680x4320": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      },
      "hevc-main-still 8192x8192": {
        "supported": false,
        "smooth": false,
        "powerEfficient": false
      }
    }
  },
  workerDecodingInfo: {
    "h264-baseline 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-baseline 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-baseline 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-baseline 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-main 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-main 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-main 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-main 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-high 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-high 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-high 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "h264-high 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile0 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile0 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile0 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile0 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile2 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile2 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile2 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "vp9-profile2 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main-10 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main-10 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main-10 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-main-10 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-high 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-high 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-high 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-high 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-professional 1920x1080": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-professional 3840x2160": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-professional 7680x4320": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "av1-professional 8192x8192": {
      "supported": true,
      "smooth": true,
      "powerEfficient": true
    },
    "hevc-main 1920x1080": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main 3840x2160": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main 7680x4320": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main 8192x8192": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main10 1920x1080": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main10 3840x2160": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main10 7680x4320": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main10 8192x8192": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-rext 1920x1080": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-rext 3840x2160": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-rext 7680x4320": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-rext 8192x8192": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main-still 1920x1080": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main-still 3840x2160": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main-still 7680x4320": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    },
    "hevc-main-still 8192x8192": {
      "supported": false,
      "smooth": false,
      "powerEfficient": false
    }
  }
} as const

/**
 * Windows maximized, as a person's Chrome reopens a window they left
 * maximized: the laptop's in Google Chrome 155 under GNOME 50 on Wayland at
 * its own 125%, and the four desktops' in Google Chrome 157 in the containers
 * the header describes, three times each. Chrome draws no frame around a
 * maximized window, which fills the work area, and the page is the window
 * less its 87 DIPs of toolbars. Under X11 the work area is the one a page
 * reads, the window at its corner; under Wayland it is GNOME Shell's, which
 * Chrome is not told, the window at 0,0: on Ubuntu the screen less its top bar
 * and dock, on Debian 13 less its top bar. At 125% the page's device pixels
 * enclose its DIPs, so its visual viewport and inner size read as more than
 * the window less the toolbars. Each page was loaded from `about:blank` by
 * DevTools, as a Session's page is. Under X11 a page that reads while it
 * parses right after launch can still get the restored frame's shadows around
 * the maximized window, in 5 of 18 reads, so these are the values Chrome
 * settles on, which a Session presents from its first read.
 */
const maximizedLinuxWindows = {
  wayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 1469, outerHeight: 832, innerWidth: 1470, innerHeight: 746 },
    viewport: { width: 1469.5999755859375, height: 745.5999755859375 },
    scrolledViewport: { width: 1454.4000244140625, height: 745.5999755859375 }
  },
  ubuntu2404Wayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 1854, outerHeight: 1048, innerWidth: 1854, innerHeight: 961 },
    viewport: { width: 1854, height: 961 },
    scrolledViewport: { width: 1839, height: 961 }
  },
  ubuntu2404Xorg: {
    geometry: { screenX: 66, screenY: 32, outerWidth: 1854, outerHeight: 1048, innerWidth: 1854, innerHeight: 961 },
    viewport: { width: 1854, height: 961 },
    scrolledViewport: { width: 1839, height: 961 }
  },
  mint768: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 1366, outerHeight: 728, innerWidth: 1366, innerHeight: 641 },
    viewport: { width: 1366, height: 641 },
    scrolledViewport: { width: 1351, height: 641 }
  },
  debianWayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 1920, outerHeight: 1048, innerWidth: 1920, innerHeight: 961 },
    viewport: { width: 1920, height: 961 },
    scrolledViewport: { width: 1905, height: 961 }
  }
} as const

/**
 * Each desktop's first window, as a new Chrome profile opens it, with what
 * its page read: GNOME on Wayland reports no work area and no window
 * position, and on X11 Plasma, GNOME and Cinnamon their panels and where
 * Chrome placed the window, 10 DIPs inside the work area. Chrome draws its
 * own frame on all of them, sized by the theme. The visual viewport of a page
 * that scrolls is the page less Chrome's scrollbar, 15 DIPs rounded to device
 * pixels.
 *
 * Chrome sizes its first window by the work area: 20 DIPs less high, and 20
 * less wide but at most 1,050 wide; on a screen at least 16:10 whose work
 * area is wider than 1,600 DIPs, half the work area less 15 wide instead.
 * Under GNOME on Wayland a page that reads its window at once can get
 * Chrome's own requested place, 10,10: Chromium keeps the place it asked for
 * until GNOME first sends the window's size
 * (`WaylandToplevelWindow::HandleToplevelConfigure`). Run headless in
 * containers, Debian 13's GNOME 48 and Ubuntu 24.04's GNOME 46 both gave
 * 10,10 to a page that read at once. On GNOME 48, with the shell asked to
 * activate the window every second, a page read 10,10 at 250 and 500 ms and
 * 0,0 from 750 ms on; without that, 10,10 for the 8 seconds sampled. On
 * GNOME 46, without the shell being asked, a page that read 1.5 seconds in
 * got 0,0, for a reason not established. The Ubuntu 26.04 laptop's GNOME 50
 * gave 0,0 at once. So the Wayland values take 0,0, where the window is once
 * GNOME has sent its size, and which a Session presents from the first read.
 */
const linuxWindows = {
  wayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 1050, outerHeight: 844, innerWidth: 1026, innerHeight: 732 },
    viewport: { width: 1026.4000244140625, height: 732 },
    scrolledViewport: { width: 1011.20001220703125, height: 732 }
  },
  x11: {
    geometry: { screenX: 10, screenY: 10, outerWidth: 945, outerHeight: 1016, innerWidth: 913, innerHeight: 887 },
    viewport: { width: 913, height: 887 },
    scrolledViewport: { width: 898, height: 887 }
  },
  ubuntu2404Wayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 945, outerHeight: 1060, innerWidth: 925, innerHeight: 950 },
    viewport: { width: 925, height: 950 },
    scrolledViewport: { width: 910, height: 950 }
  },
  ubuntu2404Xorg: {
    geometry: { screenX: 76, screenY: 42, outerWidth: 912, outerHeight: 1028, innerWidth: 868, innerHeight: 897 },
    viewport: { width: 868, height: 897 },
    scrolledViewport: { width: 853, height: 897 }
  },
  mint768: {
    geometry: { screenX: 10, screenY: 10, outerWidth: 1050, outerHeight: 708, innerWidth: 1006, innerHeight: 577 },
    viewport: { width: 1006, height: 577 },
    scrolledViewport: { width: 991, height: 577 }
  },
  debianWayland: {
    geometry: { screenX: 0, screenY: 0, outerWidth: 945, outerHeight: 1060, innerWidth: 921, innerHeight: 948 },
    viewport: { width: 921, height: 948 },
    scrolledViewport: { width: 906, height: 948 }
  }
} as const

/** The memory the laptop reports, its 8 GB as the operating system gives it. */
export const laptopPhysicalMemory = 7_278_104_576

/** The heap limit V8 gives the laptop, from the memory it reports. */
export const linuxHeapLimit = 3_739_746_304

/**
 * V8's largest heap limit, which the Plasma machine's 49 GiB gave. V8 gives
 * it from 8 GiB of reported memory up, as a Session with a representative 8,
 * 16 or 32 GiB shows; a device of 8 GB reports less, as the laptop does.
 */
export const largestHeapLimit = 4_395_630_592

/** The desktop a Linux acceptance Session was modeled on, whose Chrome gave its expected values. */
export interface LinuxMeasured {
  /** The font set the desktop's fonts were, or stood in for: the Plasma machine's were Kubuntu's. */
  readonly fontSet: LinuxFontSetName
  /** The desktop's scale, at which its window and its scripts' widths were measured. */
  readonly scale: number
  readonly graphics: (typeof linuxGraphics)["wayland" | "x11" | "nvidiaX11"]
  readonly window:
    | (typeof linuxWindows)[keyof typeof linuxWindows]
    | (typeof maximizedLinuxWindows)[keyof typeof maximizedLinuxWindows]
  readonly theme: (typeof linuxThemeColors)[keyof typeof linuxThemeColors]
  /** The scripts' fallback widths, at the desktop's own scale; not measured on the Plasma machine. */
  readonly scripts?: Readonly<Record<keyof typeof linuxFonts.scripts, number>>
  readonly heapLimit: number
}

/** The laptop under Wayland, which three Sessions share: with the representative memory, with its own, and maximized. */
const laptop = {
  fontSet: "ubuntu-26.04" as const,
  scale: 1.25,
  graphics: linuxGraphics.wayland,
  window: linuxWindows.wayland,
  theme: linuxThemeColors.yaru,
  scripts: linuxFonts.scripts
}

// The four desktops with their own distributions' fonts, each with a GPU measured under its display server,
// and its first window.
const ubuntu2404: LinuxMeasured = {
  fontSet: "ubuntu-24.04",
  scale: 1,
  graphics: linuxGraphics.wayland,
  window: linuxWindows.ubuntu2404Wayland,
  theme: linuxThemeColors.yaru,
  scripts: linuxScripts.ubuntu2404,
  heapLimit: largestHeapLimit
}
const ubuntu2404Xorg: LinuxMeasured = {
  fontSet: "ubuntu-24.04",
  scale: 1,
  graphics: linuxGraphics.nvidiaX11,
  window: linuxWindows.ubuntu2404Xorg,
  theme: linuxThemeColors.yaruX11,
  scripts: linuxScripts.ubuntu2404,
  heapLimit: largestHeapLimit
}
const mint: LinuxMeasured = {
  fontSet: "mint-22.3",
  scale: 1,
  graphics: linuxGraphics.x11,
  window: linuxWindows.mint768,
  theme: linuxThemeColors.mintYAqua,
  scripts: linuxScripts.mint,
  heapLimit: largestHeapLimit
}
const debian: LinuxMeasured = {
  fontSet: "debian-13-gnome",
  scale: 1,
  graphics: linuxGraphics.wayland,
  window: linuxWindows.debianWayland,
  theme: linuxThemeColors.adwaita,
  scripts: linuxScripts.debian,
  heapLimit: largestHeapLimit
}

/**
 * Each Linux acceptance Session's desktop, by the Session's id: the laptop
 * under Wayland, with the representative memory, with its own or maximized,
 * the Plasma machine under X11 with its NVIDIA GPU or with the laptop's Intel
 * GPU, which the laptop measured under XWayland, and four desktops with their
 * own distributions' fonts, each with its first window and maximized.
 */
const linuxMeasured: ReadonlyMap<string, LinuxMeasured> = new Map<string, LinuxMeasured>([
  ["acceptance-linux", { ...laptop, heapLimit: largestHeapLimit }],
  ["acceptance-linux-memory", { ...laptop, heapLimit: linuxHeapLimit }],
  ["acceptance-linux-x11", {
    fontSet: "ubuntu-26.04",
    scale: 1,
    graphics: linuxGraphics.nvidiaX11,
    window: linuxWindows.x11,
    theme: linuxThemeColors.breeze,
    heapLimit: largestHeapLimit
  }],
  ["acceptance-linux-intel-x11", {
    fontSet: "ubuntu-26.04",
    scale: 1,
    graphics: linuxGraphics.x11,
    window: linuxWindows.x11,
    theme: linuxThemeColors.breeze,
    heapLimit: largestHeapLimit
  }],
  ["acceptance-linux-ubuntu-24.04", ubuntu2404],
  ["acceptance-linux-ubuntu-24.04-xorg", ubuntu2404Xorg],
  ["acceptance-linux-mint", mint],
  ["acceptance-linux-debian", debian],
  ["acceptance-linux-maximized", { ...laptop, heapLimit: largestHeapLimit, window: maximizedLinuxWindows.wayland }],
  ["acceptance-linux-ubuntu-24.04-maximized", { ...ubuntu2404, window: maximizedLinuxWindows.ubuntu2404Wayland }],
  ["acceptance-linux-ubuntu-24.04-xorg-maximized", { ...ubuntu2404Xorg, window: maximizedLinuxWindows.ubuntu2404Xorg }],
  ["acceptance-linux-mint-maximized", { ...mint, window: maximizedLinuxWindows.mint768 }],
  ["acceptance-linux-debian-maximized", { ...debian, window: maximizedLinuxWindows.debianWayland }]
])

/** The ids of the Linux acceptance Sessions a desktop was measured for. */
export const linuxMeasuredIds: ReadonlyArray<string> = [...linuxMeasured.keys()]

/** The desktop the Linux Session with an id was modeled on; a Session modeled on none is a test error. */
export const linuxMeasuredFor = (id: string): LinuxMeasured =>
  linuxMeasured.get(id) ?? assert.fail(`no Linux desktop was measured for ${id}`)

/** The families Chrome on Linux sets each generic family in on every measured set, but `system-ui`, the desktop's. */
export const linuxGenericFamilies = {
  serif: "Liberation Serif",
  "sans-serif": "Liberation Sans",
  monospace: "DejaVu Sans Mono",
  emoji: "Noto Color Emoji"
} as const

/** The generic families no measured set has a font for, which Chrome sets in its standard font, serif. */
export const linuxStandardGenerics = [
  "cursive",
  "fantasy",
  "math",
  "fangsong",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded"
] as const

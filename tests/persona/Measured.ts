// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"

/** Where a page's window is, and how large it and the page are. */
interface Geometry {
  readonly screenX: number
  readonly screenY: number
  readonly outerWidth: number
  readonly outerHeight: number
  readonly innerWidth: number
  readonly innerHeight: number
}

/** The size of a page's visual viewport. */
interface Viewport {
  readonly width: number
  readonly height: number
}

/**
 * A window measured in Google Chrome 154 on a Windows 11 laptop, with what
 * its page read. Chrome lays its window out in device pixels, so the sizes a
 * page reads depend on the display scale by rounding, and no constant holds
 * at every scale: these are the values a browser must reproduce.
 */
export interface MeasuredWindow {
  readonly id: string
  readonly display: Persona["display"]
  readonly window: Persona["window"]
  readonly geometry: Geometry
  /** The visual viewport of a page that does not scroll, where measured. */
  readonly viewport?: Viewport
  /**
   * The visual viewport of a page that scrolls, where measured, or at 100%,
   * where device and CSS pixels are the same and the 15-pixel scrollbar comes
   * off whole.
   */
  readonly scrolledViewport?: Viewport
  /** The geometry in fullscreen, where measured. */
  readonly fullscreen?: Geometry
}

// The laptop's 2560x1600 panel at each display scale, with HDR on and a
// 48-pixel taskbar at the bottom.
const panel = (devicePixelRatio: number, width: number, height: number): Persona["display"] => ({
  width,
  height,
  availableWidth: width,
  availableHeight: height - 48,
  colorDepth: 30,
  pixelDepth: 30,
  devicePixelRatio,
  availableLeft: 0,
  availableTop: 0,
  colorGamut: "p3",
  highDynamicRange: true
})
const at100 = panel(1, 2560, 1600)
const at125 = panel(1.25, 2048, 1280)
const at150 = panel(1.5, 1707, 1067)

const maximized = { state: "maximized", bookmarksBar: false } as const
const maximizedWithBar = { state: "maximized", bookmarksBar: true } as const

/** Every window measured, at 100%, 125% and 150%, maximized and restored, with and without the bookmarks bar. */
export const measuredWindows: ReadonlyArray<MeasuredWindow> = [
  {
    id: "measured-100-maximized",
    display: at100,
    window: maximized,
    geometry: { screenX: 3, screenY: 3, outerWidth: 2554, outerHeight: 1546, innerWidth: 2560, innerHeight: 1465 },
    viewport: { width: 2560, height: 1465 },
    scrolledViewport: { width: 2545, height: 1465 }
  },
  {
    id: "measured-100-maximized-bookmarks",
    display: at100,
    window: maximizedWithBar,
    geometry: { screenX: 3, screenY: 3, outerWidth: 2554, outerHeight: 1546, innerWidth: 2560, innerHeight: 1431 },
    viewport: { width: 2560, height: 1431 },
    scrolledViewport: { width: 2545, height: 1431 }
  },
  {
    id: "measured-100-normal",
    display: at100,
    window: { state: "normal", bookmarksBar: false, screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003 },
    geometry: { screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003, innerWidth: 1038, innerHeight: 908 },
    viewport: { width: 1038, height: 908 },
    scrolledViewport: { width: 1023, height: 908 },
    fullscreen: { screenX: 0, screenY: 0, outerWidth: 2560, outerHeight: 1600, innerWidth: 2560, innerHeight: 1600 }
  },
  {
    id: "measured-100-normal-bookmarks",
    display: at100,
    window: { state: "normal", bookmarksBar: true, screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003 },
    geometry: { screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003, innerWidth: 1038, innerHeight: 874 },
    viewport: { width: 1038, height: 874 },
    scrolledViewport: { width: 1023, height: 874 }
  },
  {
    id: "measured-125-maximized",
    display: at125,
    window: maximized,
    geometry: { screenX: 2, screenY: 2, outerWidth: 2046, outerHeight: 1230, innerWidth: 2048, innerHeight: 1146 },
    viewport: { width: 2048, height: 1145.5999755859375 }
  },
  {
    id: "measured-125-maximized-bookmarks",
    display: at125,
    window: maximizedWithBar,
    geometry: { screenX: 2, screenY: 2, outerWidth: 2046, outerHeight: 1230, innerWidth: 2048, innerHeight: 1111 },
    viewport: { width: 2048, height: 1111.199951171875 }
  },
  {
    id: "measured-125-normal",
    display: at125,
    window: { state: "normal", bookmarksBar: false, screenX: 638, screenY: 19, outerWidth: 844, outerHeight: 803 },
    geometry: { screenX: 638, screenY: 19, outerWidth: 844, outerHeight: 803, innerWidth: 830, innerHeight: 710 },
    scrolledViewport: { width: 814.4000244140625, height: 709.5999755859375 },
    fullscreen: { screenX: 0, screenY: 0, outerWidth: 2048, outerHeight: 1280, innerWidth: 2048, innerHeight: 1280 }
  },
  {
    id: "measured-125-normal-bookmarks",
    display: at125,
    window: { state: "normal", bookmarksBar: true, screenX: 638, screenY: 19, outerWidth: 1055, outerHeight: 1004 },
    geometry: { screenX: 638, screenY: 19, outerWidth: 1055, outerHeight: 1004, innerWidth: 1040, innerHeight: 875 },
    viewport: { width: 1040, height: 875.20001220703125 }
  },
  {
    id: "measured-150-maximized",
    display: at150,
    window: maximized,
    geometry: { screenX: 0, screenY: 0, outerWidth: 1707, outerHeight: 1019, innerWidth: 1707, innerHeight: 932 },
    viewport: { width: 1707.3333740234375, height: 932 },
    fullscreen: { screenX: 7, screenY: 7, outerWidth: 1693, outerHeight: 1053, innerWidth: 1707, innerHeight: 1067 }
  },
  {
    id: "measured-150-maximized-bookmarks",
    display: at150,
    window: maximizedWithBar,
    geometry: { screenX: 0, screenY: 0, outerWidth: 1707, outerHeight: 1019, innerWidth: 1707, innerHeight: 898 },
    viewport: { width: 1707.3333740234375, height: 898 }
  },
  {
    id: "measured-150-normal",
    display: at150,
    window: { state: "normal", bookmarksBar: false, screenX: 532, screenY: 16, outerWidth: 1054, outerHeight: 1004 },
    geometry: { screenX: 532, screenY: 16, outerWidth: 1054, outerHeight: 1004, innerWidth: 1040, innerHeight: 909 },
    viewport: { width: 1040, height: 909.33331298828125 }
  },
  {
    id: "measured-150-normal-bookmarks",
    display: at150,
    window: { state: "normal", bookmarksBar: true, screenX: 532, screenY: 15, outerWidth: 1054, outerHeight: 1004 },
    geometry: { screenX: 532, screenY: 15, outerWidth: 1054, outerHeight: 1004, innerWidth: 1040, innerHeight: 875 },
    viewport: { width: 1040, height: 875.33331298828125 }
  }
]

/**
 * What Google Chrome 154 reported on the same Windows 11 laptop for WebGL and
 * WebGPU, on its Intel UHD Graphics. Chrome on Windows derives these from
 * Direct3D and its own tables, the same for every GPU except where a Windows
 * Persona's graphics change them: the vendor's name, the description and
 * device id in the renderer string, `MAX_SAMPLES` and the sample counts, three
 * uniform limits on NVIDIA, and the WebGPU adapter's info and features.
 */
export const windowsGraphics = {
  webgl: {
    /** Extension limits and compressed formats, read once every extension is enabled; null where the extension is absent. */
    extensionParameters: {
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
    },
    parameters: {
      "VENDOR": "WebKit",
      "RENDERER": "WebKit WebGL",
      "VERSION": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
      "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [32767, 32767],
      "MAX_VERTEX_ATTRIBS": 16,
      "MAX_VERTEX_UNIFORM_VECTORS": 4096,
      "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
      "MAX_VARYING_VECTORS": 30,
      "MAX_TEXTURE_IMAGE_UNITS": 16,
      "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 16,
      "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 32,
      "ALIASED_LINE_WIDTH_RANGE": [1, 1],
      "ALIASED_POINT_SIZE_RANGE": [1, 1024],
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
    extensions: [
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
    ]
  },
  webgl2: {
    /** Extension limits and compressed formats, read once every extension is enabled; null where the extension is absent. */
    extensionParameters: {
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
    },
    parameters: {
      "VENDOR": "WebKit",
      "RENDERER": "WebKit WebGL",
      "VERSION": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
      "SHADING_LANGUAGE_VERSION": "WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)",
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [32767, 32767],
      "MAX_VERTEX_ATTRIBS": 16,
      "MAX_VERTEX_UNIFORM_VECTORS": 4096,
      "MAX_FRAGMENT_UNIFORM_VECTORS": 1024,
      "MAX_VARYING_VECTORS": 30,
      "MAX_TEXTURE_IMAGE_UNITS": 16,
      "MAX_VERTEX_TEXTURE_IMAGE_UNITS": 16,
      "MAX_COMBINED_TEXTURE_IMAGE_UNITS": 32,
      "ALIASED_LINE_WIDTH_RANGE": [1, 1],
      "ALIASED_POINT_SIZE_RANGE": [1, 1024],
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
      "MAX_ELEMENTS_INDICES": 2147483647,
      "MAX_ELEMENTS_VERTICES": 2147483647,
      "MAX_FRAGMENT_INPUT_COMPONENTS": 120,
      "MAX_VERTEX_OUTPUT_COMPONENTS": 120,
      "MAX_VERTEX_UNIFORM_COMPONENTS": 16384,
      "MAX_FRAGMENT_UNIFORM_COMPONENTS": 4096,
      "MAX_VARYING_COMPONENTS": 120,
      "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS": 120,
      "MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS": 4,
      "MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS": 4,
      "MAX_VERTEX_UNIFORM_BLOCKS": 12,
      "MAX_FRAGMENT_UNIFORM_BLOCKS": 12,
      "MAX_COMBINED_UNIFORM_BLOCKS": 24,
      "MAX_UNIFORM_BUFFER_BINDINGS": 24,
      "MAX_UNIFORM_BLOCK_SIZE": 65536,
      "UNIFORM_BUFFER_OFFSET_ALIGNMENT": 256,
      "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS": 212992,
      "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS": 200704,
      "MAX_SAMPLES": 8,
      "MAX_PROGRAM_TEXEL_OFFSET": 7,
      "MIN_PROGRAM_TEXEL_OFFSET": -8,
      "MAX_TEXTURE_LOD_BIAS": 2,
      "MAX_SERVER_WAIT_TIMEOUT": 0,
      "MAX_CLIENT_WAIT_TIMEOUT_WEBGL": 0
    },
    extensions: [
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
      "WEBGL_stencil_texturing"
    ]
  },
  /**
   * The HLSL that `WEBGL_debug_shaders` gave for the probe's vertex shader,
   * once its program was linked and drawn with, the same in WebGL 1 and 2, on
   * this Intel GPU: in full when the program was compiled, and without the
   * compiler's input when Chrome loaded it from its program cache.
   */
  translatedVertexShader: {
    compiled:
      "// INITIAL HLSL BEGIN\n\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _p = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\n@@ VERTEX ATTRIBUTES @@\n\n@@ VERTEX OUTPUT @@\n\nVS_OUTPUT main(VS_INPUT input){\n@@ MAIN PROLOGUE @@\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_p, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// INITIAL HLSL END\n\n\n// COMPILER INPUT HLSL BEGIN\n\nstruct VS_OUTPUT\n{\n    float4 dx_Position : SV_Position;\n    float4 gl_Position : TEXCOORD0;\n    float4 gl_FragCoord : TEXCOORD1;\n};\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _p = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\nstruct VS_INPUT\n{\n    float2 _p : TEXCOORD0;\n};\n\nvoid initAttributes(VS_INPUT input)\n{\n    _p = input._p;\n}\n\n\nVS_OUTPUT generateOutput(VS_INPUT input)\n{\n    VS_OUTPUT output;\n    output.gl_Position = gl_Position;\n    output.dx_Position.x = gl_Position.x;\n    output.dx_Position.y = clipControlOrigin * gl_Position.y;\n    if (clipControlZeroToOne)\n    {\n        output.dx_Position.z = gl_Position.z;\n    } else {\n        output.dx_Position.z = (gl_Position.z + gl_Position.w) * 0.5;\n    }\n    output.dx_Position.w = gl_Position.w;\n    output.gl_FragCoord = gl_Position;\n\n    return output;\n}\n\nVS_OUTPUT main(VS_INPUT input){\n    initAttributes(input);\n\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_p, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// COMPILER INPUT HLSL END\n\n// VERTEX SHADER END\n",
    cached:
      "// INITIAL HLSL BEGIN\n\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _p = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\n@@ VERTEX ATTRIBUTES @@\n\n@@ VERTEX OUTPUT @@\n\nVS_OUTPUT main(VS_INPUT input){\n@@ MAIN PROLOGUE @@\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_p, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// INITIAL HLSL END\n\n\n\n// VERTEX SHADER END\n"
  },
  /** Every shader's ranges and precision, the same in WebGL 1 and 2. */
  precision: {
    "VERTEX_SHADER/LOW_FLOAT": [127, 127, 23],
    "VERTEX_SHADER/MEDIUM_FLOAT": [127, 127, 23],
    "VERTEX_SHADER/HIGH_FLOAT": [127, 127, 23],
    "VERTEX_SHADER/LOW_INT": [31, 30, 0],
    "VERTEX_SHADER/MEDIUM_INT": [31, 30, 0],
    "VERTEX_SHADER/HIGH_INT": [31, 30, 0],
    "FRAGMENT_SHADER/LOW_FLOAT": [127, 127, 23],
    "FRAGMENT_SHADER/MEDIUM_FLOAT": [127, 127, 23],
    "FRAGMENT_SHADER/HIGH_FLOAT": [127, 127, 23],
    "FRAGMENT_SHADER/LOW_INT": [31, 30, 0],
    "FRAGMENT_SHADER/MEDIUM_INT": [31, 30, 0],
    "FRAGMENT_SHADER/HIGH_INT": [31, 30, 0]
  },
  webgpu: {
    preferredCanvasFormat: "bgra8unorm",
    wgslLanguageFeatures: [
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
    ],
    /** The features every Direct3D 12 adapter reports, besides a Persona's optional ones. */
    features: [
      "clip-distances",
      "core-features-and-limits",
      "depth-clip-control",
      "depth32float-stencil8",
      "dual-source-blending",
      "float32-blendable",
      "float32-filterable",
      "indirect-first-instance",
      "primitive-index",
      "rg11b10ufloat-renderable",
      "texture-component-swizzle",
      "texture-compression-bc",
      "texture-compression-bc-sliced-3d",
      "texture-formats-tier1"
    ],
    limits: {
      "maxTextureDimension1D": 16384,
      "maxTextureDimension2D": 16384,
      "maxTextureDimension3D": 2048,
      "maxTextureArrayLayers": 2048,
      "maxBindGroups": 4,
      "maxBindGroupsPlusVertexBuffers": 24,
      "maxBindingsPerBindGroup": 1000,
      "maxDynamicUniformBuffersPerPipelineLayout": 10,
      "maxDynamicStorageBuffersPerPipelineLayout": 8,
      "maxSampledTexturesPerShaderStage": 48,
      "maxSamplersPerShaderStage": 16,
      "maxStorageBuffersPerShaderStage": 16,
      "maxStorageTexturesPerShaderStage": 8,
      "maxUniformBuffersPerShaderStage": 12,
      "maxUniformBufferBindingSize": 65536,
      "maxStorageBufferBindingSize": 2147483644,
      "minUniformBufferOffsetAlignment": 256,
      "minStorageBufferOffsetAlignment": 256,
      "maxVertexBuffers": 8,
      "maxBufferSize": 2147483648,
      "maxVertexAttributes": 30,
      "maxVertexBufferArrayStride": 2048,
      "maxInterStageShaderVariables": 28,
      "maxColorAttachments": 8,
      "maxColorAttachmentBytesPerSample": 128,
      "maxComputeWorkgroupStorageSize": 32768,
      "maxComputeInvocationsPerWorkgroup": 1024,
      "maxComputeWorkgroupSizeX": 1024,
      "maxComputeWorkgroupSizeY": 1024,
      "maxComputeWorkgroupSizeZ": 64,
      "maxComputeWorkgroupsPerDimension": 65535,
      "maxImmediateSize": 64,
      "maxStorageBuffersInFragmentStage": 16,
      "maxStorageTexturesInFragmentStage": 8,
      "maxStorageBuffersInVertexStage": 16,
      "maxStorageTexturesInVertexStage": 8
    }
  }
} as const

/**
 * What Google Chrome 154 reported on the same Windows 11 laptop for audio
 * and speech that a Windows Persona does not change: the offline rendering
 * of the probe's two graphs on its x86 CPU, and the network voices Google
 * Chrome lists after the device's own, in this order.
 */
export const windowsSound = {
  offline: {
    compressorSum: 124.04347776696522,
    compressorHash: "0d6f33df90bb7c70e12339d9c128f988eee40e58e1c53912b0df4445f927e95e",
    analyserSamplesHash: "6ec89cdfdad76848bfd5cdfa99c71bbfc5d116e9561aba1b124273cf2c07b4c9",
    analyserFrequenciesHash: "5804c1f144befe7935172f444d491adf14ceab19cb5242a5e3c1b6893452c9e1"
  },
  googleVoices: [
    { "name": "Google Deutsch", "lang": "de-DE" },
    { "name": "Google US English", "lang": "en-US" },
    { "name": "Google UK English Female", "lang": "en-GB" },
    { "name": "Google UK English Male", "lang": "en-GB" },
    { "name": "Google español", "lang": "es-ES" },
    { "name": "Google español de Estados Unidos", "lang": "es-US" },
    { "name": "Google français", "lang": "fr-FR" },
    { "name": "Google हिन्दी", "lang": "hi-IN" },
    { "name": "Google Bahasa Indonesia", "lang": "id-ID" },
    { "name": "Google italiano", "lang": "it-IT" },
    { "name": "Google 日本語", "lang": "ja-JP" },
    { "name": "Google 한국의", "lang": "ko-KR" },
    { "name": "Google Nederlands", "lang": "nl-NL" },
    { "name": "Google polski", "lang": "pl-PL" },
    { "name": "Google português do Brasil", "lang": "pt-BR" },
    { "name": "Google русский", "lang": "ru-RU" },
    { "name": "Google 普通话（中国大陆）", "lang": "zh-CN" },
    { "name": "Google 粤語（香港）", "lang": "zh-HK" },
    { "name": "Google 國語（臺灣）", "lang": "zh-TW" }
  ]
} as const

/**
 * What Google Chrome 154 answered on the same Windows 11 laptop for each
 * media type the probe asks about. Every answer is Chrome's own for Windows
 * except HEVC, which needs the GPU's HEVC decoders, and xHE-AAC, which needs
 * Windows 11 22H2 or later; this laptop has both.
 */
export const windowsMedia = {
  canPlayType: {
    "video/mp4; codecs=\"avc1.42E01E\"": "probably",
    "video/mp4; codecs=\"avc1.4D401F\"": "probably",
    "video/mp4; codecs=\"avc1.640028\"": "probably",
    "video/mp4; codecs=\"avc1.640033\"": "probably",
    "video/mp4; codecs=\"hvc1.1.6.L93.B0\"": "probably",
    "video/mp4; codecs=\"hev1.1.6.L93.B0\"": "probably",
    "video/mp4; codecs=\"hvc1.2.4.L153.B0\"": "probably",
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
    "audio/mp4; codecs=\"mp4a.40.42\"": "probably",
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
  isTypeSupported: {
    "video/mp4; codecs=\"avc1.42E01E\"": true,
    "video/mp4; codecs=\"avc1.4D401F\"": true,
    "video/mp4; codecs=\"avc1.640028\"": true,
    "video/mp4; codecs=\"avc1.640033\"": true,
    "video/mp4; codecs=\"hvc1.1.6.L93.B0\"": true,
    "video/mp4; codecs=\"hev1.1.6.L93.B0\"": true,
    "video/mp4; codecs=\"hvc1.2.4.L153.B0\"": true,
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
    "audio/mp4; codecs=\"mp4a.40.42\"": true,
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
  }
} as const

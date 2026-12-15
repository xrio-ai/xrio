// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "xrio-contract"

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
 * at every scale: these are the values a browser must reproduce. A restored
 * window is here only where its device pixels were measured, or are its CSS
 * pixels at 100%: the same CSS rectangle can be several windows in device
 * pixels, which lay a page out differently.
 */
export interface MeasuredWindow {
  readonly id: string
  readonly display: Persona["display"]
  readonly window: Persona["window"]
  readonly geometry: Geometry
  /** The visual viewport of a page that does not scroll. */
  readonly viewport: Viewport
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
// 48-pixel taskbar at the bottom. Windows was signed in at 150% throughout:
// the 100% and 125% windows were measured after changing the scale without
// signing out, so Windows kept 150% for its system metrics.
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
  highDynamicRange: true,
  ...(devicePixelRatio === 1.5 ? {} : { systemScale: 1.5 })
})
const at100 = panel(1, 2560, 1600)
const at125 = panel(1.25, 2048, 1280)
const at150 = panel(1.5, 1707, 1067)

const maximized = { state: "maximized", bookmarksBar: false } as const
const maximizedWithBar = { state: "maximized", bookmarksBar: true } as const

/**
 * Every window measured: maximized at 100%, 125% and 150%, with and without
 * the bookmarks bar; restored at 100%, where device and CSS pixels are the
 * same, with and without it; and restored at 150% in three windows one device
 * pixel apart in width, measured with their device pixels on 2026-10-08 in
 * Chrome 154.0.8037.98, two of which read alike to a page but lay it out
 * differently.
 */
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
    window: { state: "normal", bookmarksBar: false, x: 798, y: 24, width: 1054, height: 1003 },
    geometry: { screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003, innerWidth: 1038, innerHeight: 908 },
    viewport: { width: 1038, height: 908 },
    scrolledViewport: { width: 1023, height: 908 },
    fullscreen: { screenX: 0, screenY: 0, outerWidth: 2560, outerHeight: 1600, innerWidth: 2560, innerHeight: 1600 }
  },
  {
    id: "measured-100-normal-bookmarks",
    display: at100,
    window: { state: "normal", bookmarksBar: true, x: 798, y: 24, width: 1054, height: 1003 },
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
  ...([1580, 1581, 1582] as const).map((width): MeasuredWindow => ({
    id: `measured-150-normal-${width}`,
    display: at150,
    window: { state: "normal", bookmarksBar: false, x: 798, y: 18, width, height: 1447 },
    // Each window's client area is 22 device pixels narrower, an 11-pixel
    // border on each side: 1558 and 1559 lay a page out 1039 and 1040 wide.
    geometry: {
      screenX: 532,
      screenY: 12,
      outerWidth: width === 1582 ? 1055 : 1054,
      outerHeight: 965,
      innerWidth: width === 1580 ? 1039 : 1040,
      innerHeight: 871
    },
    viewport: { width: width === 1580 ? 1039.3333740234375 : 1040, height: 871.33331298828125 }
  }))
]

/**
 * What Google Chrome 154 reported on the same Windows 11 laptop for WebGL and
 * WebGPU, on its Intel UHD Graphics. Chrome on Windows derives these from
 * Direct3D and its own tables, the same for every GPU except where a Windows
 * Persona's graphics change them: the vendor's name, the description and
 * device id in the renderer string, `MAX_SAMPLES` and the sample counts, three
 * uniform limits on NVIDIA, and the WebGPU adapter's info and features.
 * From Chromium 159, WebGL 2 also offers `WEBGL_shader_pixel_local_storage`
 * wherever ANGLE has it, as its Direct3D 11 backend has from feature level
 * 11_0 (`renderer11_utils.cpp`); that extension is from source.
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
      "WEBGL_shader_pixel_local_storage",
      "WEBGL_stencil_texturing"
    ]
  },
  /**
   * The HLSL that `WEBGL_debug_shaders` gave for the probe's vertex shader,
   * once its program was linked and drawn with, the same in WebGL 1 and 2, on
   * this Intel GPU: in full when the program was compiled, and without the
   * compiler's input when Chrome loaded it from its program cache. The capture
   * was Chrome 154's; its user names are written as ANGLE writes them from
   * Chromium 159, `_u<name>` where 154 wrote `_<name>`.
   */
  translatedVertexShader: {
    compiled:
      "// INITIAL HLSL BEGIN\n\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _up = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\n@@ VERTEX ATTRIBUTES @@\n\n@@ VERTEX OUTPUT @@\n\nVS_OUTPUT main(VS_INPUT input){\n@@ MAIN PROLOGUE @@\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_up, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// INITIAL HLSL END\n\n\n// COMPILER INPUT HLSL BEGIN\n\nstruct VS_OUTPUT\n{\n    float4 dx_Position : SV_Position;\n    float4 gl_Position : TEXCOORD0;\n    float4 gl_FragCoord : TEXCOORD1;\n};\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _up = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\nstruct VS_INPUT\n{\n    float2 _up : TEXCOORD0;\n};\n\nvoid initAttributes(VS_INPUT input)\n{\n    _up = input._up;\n}\n\n\nVS_OUTPUT generateOutput(VS_INPUT input)\n{\n    VS_OUTPUT output;\n    output.gl_Position = gl_Position;\n    output.dx_Position.x = gl_Position.x;\n    output.dx_Position.y = clipControlOrigin * gl_Position.y;\n    if (clipControlZeroToOne)\n    {\n        output.dx_Position.z = gl_Position.z;\n    } else {\n        output.dx_Position.z = (gl_Position.z + gl_Position.w) * 0.5;\n    }\n    output.dx_Position.w = gl_Position.w;\n    output.gl_FragCoord = gl_Position;\n\n    return output;\n}\n\nVS_OUTPUT main(VS_INPUT input){\n    initAttributes(input);\n\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_up, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// COMPILER INPUT HLSL END\n\n// VERTEX SHADER END\n",
    cached:
      "// INITIAL HLSL BEGIN\n\n#pragma warning( disable: 3081 3556 3557 3571 )\nfloat4 vec4_ctor(float2 x0, float x1, float x2)\n{\n    return float4(x0, x1, x2);\n}\n#ifdef ANGLE_ENABLE_LOOP_FLATTEN\n#define LOOP [loop]\n#define FLATTEN [flatten]\n#else\n#define LOOP\n#define FLATTEN\n#endif\n// Attributes\nstatic float2 _up = {0, 0};\n\nstatic float4 gl_Position = float4(0, 0, 0, 0);\n\n// Varyings\n\ncbuffer DriverConstants : register(b1)\n{\n    float2 dx_ViewScale  : packoffset(c1);\n    float clipControlOrigin : packoffset(c1.z);\n    float clipControlZeroToOne : packoffset(c1.w);\n};\n\n@@ VERTEX ATTRIBUTES @@\n\n@@ VERTEX OUTPUT @@\n\nVS_OUTPUT main(VS_INPUT input){\n@@ MAIN PROLOGUE @@\n(gl_Position = float4(0.0, 0.0, 0.0, 0.0));\n(gl_Position = vec4_ctor(_up, 0.0, 1.0));\nreturn generateOutput(input);\n}\n\n// INITIAL HLSL END\n\n\n\n// VERTEX SHADER END\n"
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
 * that a Windows Persona does not change: the offline rendering of the
 * probe's two graphs on its x86 CPU.
 */
export const windowsSound = {
  offline: {
    compressorSum: 124.04347776696522,
    compressorHash: "0d6f33df90bb7c70e12339d9c128f988eee40e58e1c53912b0df4445f927e95e",
    analyserSamplesHash: "6ec89cdfdad76848bfd5cdfa99c71bbfc5d116e9561aba1b124273cf2c07b4c9",
    analyserFrequenciesHash: "5804c1f144befe7935172f444d491adf14ceab19cb5242a5e3c1b6893452c9e1"
  }
} as const

/**
 * The network voices Google Chrome lists after the device's own, in this
 * order: Google Chrome 154 on the Windows 11 laptop and Google Chrome 155 on
 * the Ubuntu 26.04 laptop listed the same.
 */
export const googleNetworkVoices = [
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
] as const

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

/** The CSS system color keywords a page may use: CSS Color 4's, then those it deprecates. */
export const systemColorKeywords = [
  "AccentColor",
  "AccentColorText",
  "ActiveText",
  "ButtonBorder",
  "ButtonFace",
  "ButtonText",
  "Canvas",
  "CanvasText",
  "Field",
  "FieldText",
  "GrayText",
  "Highlight",
  "HighlightText",
  "LinkText",
  "Mark",
  "MarkText",
  "SelectedItem",
  "SelectedItemText",
  "VisitedText",
  "ActiveBorder",
  "ActiveCaption",
  "AppWorkspace",
  "Background",
  "ButtonHighlight",
  "ButtonShadow",
  "CaptionText",
  "InactiveBorder",
  "InactiveCaption",
  "InactiveCaptionText",
  "InfoBackground",
  "InfoText",
  "Menu",
  "MenuText",
  "Scrollbar",
  "ThreeDDarkShadow",
  "ThreeDFace",
  "ThreeDHighlight",
  "ThreeDLightShadow",
  "ThreeDShadow",
  "Window",
  "WindowFrame",
  "WindowText"
] as const

/** A CSS system color keyword. */
export type SystemColorKeyword = typeof systemColorKeywords[number]

/** What one color scheme gives a page: each keyword's color, and those of a canvas and controls. */
interface SchemeColors {
  readonly keywords: Readonly<Record<SystemColorKeyword, string>>
  /** Each keyword as the fill style of a canvas in the scheme, null where the canvas refuses it. */
  readonly canvas: Readonly<Record<SystemColorKeyword, string | null>>
  /** A select's background, a range input's color and a button's background, from Chrome's style sheets. */
  readonly controls: { readonly select: string; readonly range: string; readonly button: string }
}

/**
 * What Google Chrome 155.0.8059.40 resolved on the same Windows 11 laptop,
 * in 26H2 with Windows' default colors, apps in light mode and forced colors
 * off, for each CSS system color keyword, in a light and a dark color scheme,
 * with the colors of a canvas in each and of controls, and the fill styles of
 * an OffscreenCanvas, which no document's colors reach. Chrome takes a light
 * scheme's colors from Windows' current system colors, here its defaults, and
 * gives a dark scheme Chromium's own; Chrome on Windows takes `Highlight` as
 * given, where Chromium's own theme, which an OffscreenCanvas uses, blends it
 * with white. Headless and headed Chrome, in SSH's session and in the
 * desktop's, read the same. A device with apps in dark mode was not measured;
 * it is expected to read the same, since Chrome builds a page's light colors
 * in a light mode whatever its own (`WebContentsImpl::GetColorProviderColorMaps`)
 * and Windows' system colors do not follow the app mode
 * (`ui/color/win/css_system_color_mixer_win.cc`). A Windows 10 Session is
 * expected to read the same, though none was measured: Windows 10 22H2's
 * install image holds the same default colors and new-user template as the
 * laptop's Windows 11 26H2, and a new Windows 10 profile is inferred to
 * replace the template's older `Hilight` with the default, as Windows 11's did.
 * Chrome 154 derives these in the same code, from the same values. From
 * Chromium 159, a canvas and an OffscreenCanvas take `AccentColor` and
 * `AccentColorText` too, which earlier versions refused: Chrome's default
 * accent and white, as the keywords give, outside an installed web app
 * (`StyleColor::IsSystemColorIncludingDeprecated`), as Chrome for Testing 159
 * reads on Linux; on Windows, from source.
 */
export const windowsSystemColors = {
  light: {
    keywords: {
      AccentColor: "rgb(0, 117, 255)",
      AccentColorText: "rgb(255, 255, 255)",
      ActiveText: "rgb(0, 102, 204)",
      ButtonBorder: "rgb(0, 0, 0)",
      ButtonFace: "rgb(240, 240, 240)",
      ButtonText: "rgb(0, 0, 0)",
      Canvas: "rgb(255, 255, 255)",
      CanvasText: "rgb(0, 0, 0)",
      Field: "rgb(255, 255, 255)",
      FieldText: "rgb(0, 0, 0)",
      GrayText: "rgb(109, 109, 109)",
      Highlight: "rgb(0, 120, 215)",
      HighlightText: "rgb(255, 255, 255)",
      LinkText: "rgb(0, 102, 204)",
      Mark: "rgb(255, 255, 0)",
      MarkText: "rgb(0, 0, 0)",
      SelectedItem: "rgb(25, 103, 210)",
      SelectedItemText: "rgb(255, 255, 255)",
      VisitedText: "rgb(0, 102, 204)",
      ActiveBorder: "rgb(0, 0, 0)",
      ActiveCaption: "rgb(255, 255, 255)",
      AppWorkspace: "rgb(255, 255, 255)",
      Background: "rgb(255, 255, 255)",
      ButtonHighlight: "rgb(240, 240, 240)",
      ButtonShadow: "rgb(240, 240, 240)",
      CaptionText: "rgb(0, 0, 0)",
      InactiveBorder: "rgb(0, 0, 0)",
      InactiveCaption: "rgb(255, 255, 255)",
      InactiveCaptionText: "rgb(128, 128, 128)",
      InfoBackground: "rgb(255, 255, 255)",
      InfoText: "rgb(0, 0, 0)",
      Menu: "rgb(255, 255, 255)",
      MenuText: "rgb(0, 0, 0)",
      Scrollbar: "rgb(255, 255, 255)",
      ThreeDDarkShadow: "rgb(0, 0, 0)",
      ThreeDFace: "rgb(240, 240, 240)",
      ThreeDHighlight: "rgb(0, 0, 0)",
      ThreeDLightShadow: "rgb(0, 0, 0)",
      ThreeDShadow: "rgb(0, 0, 0)",
      Window: "rgb(255, 255, 255)",
      WindowFrame: "rgb(0, 0, 0)",
      WindowText: "rgb(0, 0, 0)"
    },
    canvas: {
      AccentColor: "#0075ff",
      AccentColorText: "#ffffff",
      ActiveText: "#0066cc",
      ButtonBorder: "#000000",
      ButtonFace: "#f0f0f0",
      ButtonText: "#000000",
      Canvas: "#ffffff",
      CanvasText: "#000000",
      Field: "#ffffff",
      FieldText: "#000000",
      GrayText: "#6d6d6d",
      Highlight: "#0078d7",
      HighlightText: "#ffffff",
      LinkText: "#0066cc",
      Mark: "#ffff00",
      MarkText: "#000000",
      SelectedItem: "#1967d2",
      SelectedItemText: "#ffffff",
      VisitedText: "#0066cc",
      ActiveBorder: "#000000",
      ActiveCaption: "#ffffff",
      AppWorkspace: "#ffffff",
      Background: "#ffffff",
      ButtonHighlight: "#f0f0f0",
      ButtonShadow: "#f0f0f0",
      CaptionText: "#000000",
      InactiveBorder: "#000000",
      InactiveCaption: "#ffffff",
      InactiveCaptionText: "#808080",
      InfoBackground: "#ffffff",
      InfoText: "#000000",
      Menu: "#ffffff",
      MenuText: "#000000",
      Scrollbar: "#ffffff",
      ThreeDDarkShadow: "#000000",
      ThreeDFace: "#f0f0f0",
      ThreeDHighlight: "#000000",
      ThreeDLightShadow: "#000000",
      ThreeDShadow: "#000000",
      Window: "#ffffff",
      WindowFrame: "#000000",
      WindowText: "#000000"
    },
    controls: { select: "rgb(255, 255, 255)", range: "rgb(16, 16, 16)", button: "rgb(240, 240, 240)" }
  },
  dark: {
    keywords: {
      AccentColor: "rgb(0, 117, 255)",
      AccentColorText: "rgb(255, 255, 255)",
      ActiveText: "rgb(255, 0, 0)",
      ButtonBorder: "rgb(255, 255, 255)",
      ButtonFace: "rgb(107, 107, 107)",
      ButtonText: "rgb(255, 255, 255)",
      Canvas: "rgb(18, 18, 18)",
      CanvasText: "rgb(255, 255, 255)",
      Field: "rgb(59, 59, 59)",
      FieldText: "rgb(255, 255, 255)",
      GrayText: "rgb(128, 128, 128)",
      Highlight: "rgb(25, 103, 210)",
      HighlightText: "rgb(255, 255, 255)",
      LinkText: "rgb(158, 158, 255)",
      Mark: "rgb(255, 255, 0)",
      MarkText: "rgb(0, 0, 0)",
      SelectedItem: "rgb(153, 200, 255)",
      SelectedItemText: "rgb(59, 59, 59)",
      VisitedText: "rgb(208, 173, 240)",
      ActiveBorder: "rgb(255, 255, 255)",
      ActiveCaption: "rgb(18, 18, 18)",
      AppWorkspace: "rgb(18, 18, 18)",
      Background: "rgb(18, 18, 18)",
      ButtonHighlight: "rgb(107, 107, 107)",
      ButtonShadow: "rgb(107, 107, 107)",
      CaptionText: "rgb(255, 255, 255)",
      InactiveBorder: "rgb(255, 255, 255)",
      InactiveCaption: "rgb(18, 18, 18)",
      InactiveCaptionText: "rgb(128, 128, 128)",
      InfoBackground: "rgb(18, 18, 18)",
      InfoText: "rgb(255, 255, 255)",
      Menu: "rgb(18, 18, 18)",
      MenuText: "rgb(255, 255, 255)",
      Scrollbar: "rgb(18, 18, 18)",
      ThreeDDarkShadow: "rgb(255, 255, 255)",
      ThreeDFace: "rgb(107, 107, 107)",
      ThreeDHighlight: "rgb(255, 255, 255)",
      ThreeDLightShadow: "rgb(255, 255, 255)",
      ThreeDShadow: "rgb(255, 255, 255)",
      Window: "rgb(18, 18, 18)",
      WindowFrame: "rgb(255, 255, 255)",
      WindowText: "rgb(255, 255, 255)"
    },
    canvas: {
      AccentColor: "#0075ff",
      AccentColorText: "#ffffff",
      ActiveText: "#ff0000",
      ButtonBorder: "#ffffff",
      ButtonFace: "#6b6b6b",
      ButtonText: "#ffffff",
      Canvas: "#121212",
      CanvasText: "#ffffff",
      Field: "#3b3b3b",
      FieldText: "#ffffff",
      GrayText: "#808080",
      Highlight: "#1967d2",
      HighlightText: "#ffffff",
      LinkText: "#9e9eff",
      Mark: "#ffff00",
      MarkText: "#000000",
      SelectedItem: "#99c8ff",
      SelectedItemText: "#3b3b3b",
      VisitedText: "#d0adf0",
      ActiveBorder: "#ffffff",
      ActiveCaption: "#121212",
      AppWorkspace: "#121212",
      Background: "#121212",
      ButtonHighlight: "#6b6b6b",
      ButtonShadow: "#6b6b6b",
      CaptionText: "#ffffff",
      InactiveBorder: "#ffffff",
      InactiveCaption: "#121212",
      InactiveCaptionText: "#808080",
      InfoBackground: "#121212",
      InfoText: "#ffffff",
      Menu: "#121212",
      MenuText: "#ffffff",
      Scrollbar: "#121212",
      ThreeDDarkShadow: "#ffffff",
      ThreeDFace: "#6b6b6b",
      ThreeDHighlight: "#ffffff",
      ThreeDLightShadow: "#ffffff",
      ThreeDShadow: "#ffffff",
      Window: "#121212",
      WindowFrame: "#ffffff",
      WindowText: "#ffffff"
    },
    controls: { select: "rgb(59, 59, 59)", range: "rgb(255, 255, 255)", button: "rgb(107, 107, 107)" }
  },
  offscreenCanvas: {
    AccentColor: "#0075ff",
    AccentColorText: "#ffffff",
    ActiveText: "#ff0000",
    ButtonBorder: "#767676",
    ButtonFace: "#efefef",
    ButtonText: "#000000",
    Canvas: "#ffffff",
    CanvasText: "#000000",
    Field: "#ffffff",
    FieldText: "#000000",
    GrayText: "#808080",
    Highlight: "rgba(0, 65, 198, 0.8)",
    HighlightText: "#ffffff",
    LinkText: "#0000ee",
    Mark: "#ffff00",
    MarkText: "#000000",
    SelectedItem: "#1967d2",
    SelectedItemText: "#ffffff",
    VisitedText: "#551a8b",
    ActiveBorder: "#767676",
    ActiveCaption: "#ffffff",
    AppWorkspace: "#ffffff",
    Background: "#ffffff",
    ButtonHighlight: "#efefef",
    ButtonShadow: "#efefef",
    CaptionText: "#000000",
    InactiveBorder: "#767676",
    InactiveCaption: "#ffffff",
    InactiveCaptionText: "#808080",
    InfoBackground: "#ffffff",
    InfoText: "#000000",
    Menu: "#ffffff",
    MenuText: "#000000",
    Scrollbar: "#ffffff",
    ThreeDDarkShadow: "#767676",
    ThreeDFace: "#efefef",
    ThreeDHighlight: "#767676",
    ThreeDLightShadow: "#767676",
    ThreeDShadow: "#767676",
    Window: "#ffffff",
    WindowFrame: "#767676",
    WindowText: "#000000"
  }
} as const satisfies {
  readonly light: SchemeColors
  readonly dark: SchemeColors
  readonly offscreenCanvas: Readonly<Record<SystemColorKeyword, string | null>>
}

/**
 * Where Chromium 154 on Linux gives a page other colors than Chrome on
 * Windows, measured in Xrio Browser without a Persona: the keywords that
 * differ in each scheme, and the controls Linux's own style sheet colors.
 */
export const linuxSystemColors = {
  light: {
    keywords: {
      ActiveText: "rgb(255, 0, 0)",
      ButtonFace: "rgb(239, 239, 239)",
      GrayText: "rgb(128, 128, 128)",
      Highlight: "rgba(0, 65, 198, 0.8)",
      LinkText: "rgb(0, 0, 238)",
      VisitedText: "rgb(85, 26, 139)",
      ButtonHighlight: "rgb(239, 239, 239)",
      ButtonShadow: "rgb(239, 239, 239)",
      ThreeDFace: "rgb(239, 239, 239)"
    },
    controls: { select: "rgb(239, 239, 239)", range: "rgb(157, 150, 142)" }
  },
  dark: {
    keywords: {
      Highlight: "rgba(0, 65, 198, 0.8)"
    },
    controls: { select: "rgb(107, 107, 107)", range: "rgb(157, 150, 142)" }
  }
} as const

/**
 * The 48 keys of the US layout's map, as `navigator.keyboard` gave it in
 * Google Chrome 155.0.8059.40 on the same Windows 11 laptop, in 26H2 with the
 * US layout, in October 2026. Windows' US layout types a backslash on
 * `IntlBackslash`, where XKB's types `<`, and nothing on `IntlYen`, which
 * Chrome's own table of writing-system keys lists. An Arm, 32-bit, WOW64 or
 * Windows 10 Session is expected to read the same, though none was measured:
 * Chrome on Windows builds the map by asking the active layout what each key
 * types (`ui/events/keycodes/dom/dom_keyboard_layout_map_win.cc`), with no
 * case for the device's architecture or the system's release.
 */
export const windowsUsKeyboardLayout: ReadonlyArray<readonly [string, string]> = [
  ["Backquote", "`"],
  ["Backslash", "\\"],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Comma", ","],
  ...Array.from({ length: 10 }, (_, digit) => [`Digit${digit}`, String(digit)] as const),
  ["Equal", "="],
  ["IntlBackslash", "\\"],
  ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => [`Key${letter}`, letter.toLowerCase()] as const),
  ["Minus", "-"],
  ["Period", "."],
  ["Quote", "'"],
  ["Semicolon", ";"],
  ["Slash", "/"]
]

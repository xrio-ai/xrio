// SPDX-License-Identifier: BSD-3-Clause
// Copyright 2018 The ANGLE Project Authors.
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions
// are met:
//
//     Redistributions of source code must retain the above copyright
//     notice, this list of conditions and the following disclaimer.
//
//     Redistributions in binary form must reproduce the above
//     copyright notice, this list of conditions and the following
//     disclaimer in the documentation and/or other materials provided
//     with the distribution.
//
//     Neither the name of TransGaming Inc., Google Inc., 3DLabs Inc.
//     Ltd., nor the names of their contributors may be used to endorse
//     or promote products derived from this software without specific
//     prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS
// FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE
// COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT,
// INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
// BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
// LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
// CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
// LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
// ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.
//
// Ported to C++ in Chromium from the HLSL generation of ANGLE's Direct3D
// link step, in Chromium 159's third_party/angle: libANGLE/renderer/d3d/
// DynamicHLSL.cpp and ProgramD3D.cpp, libANGLE/VaryingPacking.cpp and
// ProgramExecutable.cpp, common/utilities.cpp, and the translator's
// hlsl/OutputHLSL.cpp. The port keeps ANGLE's order and text exactly for
// what a WebGL program on Direct3D 11 reaches, and leaves out what it cannot
// reach: shader I/O blocks, tessellation, and geometry shaders that select
// the view.
#include "xrio/gpu/direct3d11_link.h"

#include <algorithm>
#include <array>
#include <climits>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>

#include "base/memory/raw_ptr.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"

namespace xrio {
namespace {

enum class Stage { kNone, kVertex, kFragment, kGeometry };

// GL type helpers, as in ANGLE's common/utilities.cpp.

bool IsMatrixType(GLenum type) {
  switch (type) {
    case GL_FLOAT_MAT2:
    case GL_FLOAT_MAT3:
    case GL_FLOAT_MAT4:
    case GL_FLOAT_MAT2x3:
    case GL_FLOAT_MAT3x2:
    case GL_FLOAT_MAT2x4:
    case GL_FLOAT_MAT4x2:
    case GL_FLOAT_MAT3x4:
    case GL_FLOAT_MAT4x3:
      return true;
    default:
      return false;
  }
}

GLenum TransposeMatrixType(GLenum type) {
  switch (type) {
    case GL_FLOAT_MAT2x3:
      return GL_FLOAT_MAT3x2;
    case GL_FLOAT_MAT3x2:
      return GL_FLOAT_MAT2x3;
    case GL_FLOAT_MAT2x4:
      return GL_FLOAT_MAT4x2;
    case GL_FLOAT_MAT4x2:
      return GL_FLOAT_MAT2x4;
    case GL_FLOAT_MAT3x4:
      return GL_FLOAT_MAT4x3;
    case GL_FLOAT_MAT4x3:
      return GL_FLOAT_MAT3x4;
    default:
      return type;
  }
}

int VariableRowCount(GLenum type) {
  switch (type) {
    case GL_NONE:
      return 0;
    case GL_FLOAT_MAT2:
    case GL_FLOAT_MAT3x2:
    case GL_FLOAT_MAT4x2:
      return 2;
    case GL_FLOAT_MAT3:
    case GL_FLOAT_MAT2x3:
    case GL_FLOAT_MAT4x3:
      return 3;
    case GL_FLOAT_MAT4:
    case GL_FLOAT_MAT2x4:
    case GL_FLOAT_MAT3x4:
      return 4;
    default:
      return 1;
  }
}

int VariableColumnCount(GLenum type) {
  switch (type) {
    case GL_NONE:
      return 0;
    case GL_BOOL_VEC2:
    case GL_FLOAT_VEC2:
    case GL_INT_VEC2:
    case GL_UNSIGNED_INT_VEC2:
    case GL_FLOAT_MAT2:
    case GL_FLOAT_MAT2x3:
    case GL_FLOAT_MAT2x4:
      return 2;
    case GL_BOOL_VEC3:
    case GL_FLOAT_VEC3:
    case GL_INT_VEC3:
    case GL_UNSIGNED_INT_VEC3:
    case GL_FLOAT_MAT3:
    case GL_FLOAT_MAT3x2:
    case GL_FLOAT_MAT3x4:
      return 3;
    case GL_BOOL_VEC4:
    case GL_FLOAT_VEC4:
    case GL_INT_VEC4:
    case GL_UNSIGNED_INT_VEC4:
    case GL_FLOAT_MAT4:
    case GL_FLOAT_MAT4x2:
    case GL_FLOAT_MAT4x3:
      return 4;
    default:
      return 1;
  }
}

int VariableComponentCount(GLenum type) {
  return VariableRowCount(type) * VariableColumnCount(type);
}

GLenum VariableComponentType(GLenum type) {
  switch (type) {
    case GL_BOOL:
    case GL_BOOL_VEC2:
    case GL_BOOL_VEC3:
    case GL_BOOL_VEC4:
      return GL_BOOL;
    case GL_INT:
    case GL_INT_VEC2:
    case GL_INT_VEC3:
    case GL_INT_VEC4:
      return GL_INT;
    case GL_UNSIGNED_INT:
    case GL_UNSIGNED_INT_VEC2:
    case GL_UNSIGNED_INT_VEC3:
    case GL_UNSIGNED_INT_VEC4:
      return GL_UNSIGNED_INT;
    default:
      return GL_FLOAT;
  }
}

int VariableRegisterCount(GLenum type) {
  return IsMatrixType(type) ? VariableColumnCount(type) : 1;
}

int VariableSortOrder(GLenum type) {
  switch (type) {
    case GL_FLOAT_MAT4:
    case GL_FLOAT_MAT2x4:
    case GL_FLOAT_MAT3x4:
    case GL_FLOAT_MAT4x2:
    case GL_FLOAT_MAT4x3:
      return 0;
    case GL_FLOAT_MAT2:
      return 1;
    case GL_FLOAT_VEC4:
    case GL_INT_VEC4:
    case GL_BOOL_VEC4:
    case GL_UNSIGNED_INT_VEC4:
      return 2;
    case GL_FLOAT_MAT3:
    case GL_FLOAT_MAT2x3:
    case GL_FLOAT_MAT3x2:
      return 3;
    case GL_FLOAT_VEC3:
    case GL_INT_VEC3:
    case GL_BOOL_VEC3:
    case GL_UNSIGNED_INT_VEC3:
      return 4;
    case GL_FLOAT_VEC2:
    case GL_INT_VEC2:
    case GL_BOOL_VEC2:
    case GL_UNSIGNED_INT_VEC2:
      return 5;
    default:
      return 6;
  }
}

std::string Str(size_t value) {
  return base::NumberToString(value);
}

// As ANGLE's OutputHLSL decorates the name of an attribute, a varying or a
// struct's field.
std::string Decorate(const std::string& name) {
  return name.starts_with("gl_") ? name : "_u" + name;
}

void ReplaceFirst(std::string& text,
                  std::string_view stub,
                  std::string_view replacement) {
  const size_t found = text.find(stub);
  if (found != std::string::npos) {
    text.replace(found, stub.size(), replacement);
  }
}

constexpr std::string_view kVertexAttributesStub = "@@ VERTEX ATTRIBUTES @@";
constexpr std::string_view kVertexOutputStub = "@@ VERTEX OUTPUT @@";
constexpr std::string_view kPixelOutputStub = "@@ PIXEL OUTPUT @@";
constexpr std::string_view kPixelMainParametersStub =
    "@@ PIXEL MAIN PARAMETERS @@";
constexpr std::string_view kMainPrologueStub = "@@ MAIN PROLOGUE @@";

// The flags ANGLE's Direct3D backend reads from a shader's HLSL.
struct ShaderFlags {
  explicit ShaderFlags(const Direct3D11Shader* shader) {
    if (!shader) {
      return;
    }
    const auto uses = [shader](std::string_view marker) {
      return shader->hlsl.find(marker) != std::string::npos;
    };
    uses_multiple_render_targets = uses("GL_USES_MRT");
    uses_frag_color = uses("GL_USES_FRAG_COLOR");
    uses_secondary_color = uses("GL_USES_SECONDARY_COLOR");
    uses_frag_coord = uses("GL_USES_FRAG_COORD");
    uses_front_facing = uses("GL_USES_FRONT_FACING");
    uses_sample_id = uses("GL_USES_SAMPLE_ID");
    uses_sample_position = uses("GL_USES_SAMPLE_POSITION");
    uses_sample_mask_in = uses("GL_USES_SAMPLE_MASK_IN");
    uses_sample_mask = uses("GL_USES_SAMPLE_MASK_OUT");
    uses_point_size = uses("GL_USES_POINT_SIZE");
    uses_point_coord = uses("GL_USES_POINT_COORD");
    has_multiview_enabled = uses("GL_MULTIVIEW_ENABLED");
    uses_view_id = uses("GL_USES_VIEW_ID");
    if (uses("GL_USES_FRAG_DEPTH_GREATER")) {
      frag_depth_usage = FragDepthUsage::kGreater;
    } else if (uses("GL_USES_FRAG_DEPTH_LESS")) {
      frag_depth_usage = FragDepthUsage::kLess;
    } else if (uses("GL_USES_FRAG_DEPTH")) {
      frag_depth_usage = FragDepthUsage::kAny;
    }
    clip_distance_size = shader->clip_distance_size;
    cull_distance_size = shader->cull_distance_size;
  }

  enum class FragDepthUsage { kUnused, kAny, kGreater, kLess };

  bool uses_multiple_render_targets = false;
  bool uses_frag_color = false;
  bool uses_secondary_color = false;
  bool uses_frag_coord = false;
  bool uses_front_facing = false;
  bool uses_sample_id = false;
  bool uses_sample_position = false;
  bool uses_sample_mask_in = false;
  bool uses_sample_mask = false;
  bool uses_point_size = false;
  bool uses_point_coord = false;
  bool has_multiview_enabled = false;
  bool uses_view_id = false;
  FragDepthUsage frag_depth_usage = FragDepthUsage::kUnused;
  int clip_distance_size = 0;
  int cull_distance_size = 0;
};

using FragDepthUsage = ShaderFlags::FragDepthUsage;

// Varying packing, as ANGLE's front end does it for WebGL.

struct VaryingRef {
  raw_ptr<const sh::ShaderVariable> varying = nullptr;
  Stage stage = Stage::kNone;
  std::string parent_struct_name;
};

struct ProgramVaryingRef {
  raw_ptr<const sh::ShaderVariable> front = nullptr;
  raw_ptr<const sh::ShaderVariable> back = nullptr;
  Stage front_stage = Stage::kNone;
  Stage back_stage = Stage::kNone;
};

struct PackedVarying {
  bool IsStructField() const {
    return front.varying ? !front.parent_struct_name.empty()
                         : !back.parent_struct_name.empty();
  }
  bool IsTransformFeedbackArrayElement() const {
    return is_transform_feedback && array_index != GL_INVALID_INDEX;
  }
  const sh::ShaderVariable& Varying() const {
    return front.varying ? *front.varying : *back.varying;
  }
  const std::string& ParentStructName() const {
    return front.varying ? front.parent_struct_name : back.parent_struct_name;
  }
  std::string FullName(Stage stage) const {
    const VaryingRef& ref = stage == front.stage ? front : back;
    std::string name;
    if (IsStructField()) {
      name = ref.parent_struct_name + ".";
    }
    name += ref.varying->name;
    if (array_index != GL_INVALID_INDEX) {
      name += "[" + Str(array_index) + "]";
    }
    return name;
  }
  bool VertexOnly() const {
    return front.stage == Stage::kVertex && back.varying == nullptr;
  }
  unsigned int BasicTypeElementCount() const {
    const std::vector<unsigned int>& sizes =
        front.varying ? front.varying->arraySizes : back.varying->arraySizes;
    return sizes.empty() ? 1u : sizes.back();
  }

  VaryingRef front;
  VaryingRef back;
  sh::InterpolationType interpolation = sh::INTERPOLATION_SMOOTH;
  GLuint array_index = GL_INVALID_INDEX;
  bool is_transform_feedback = false;
  GLuint field_index = 0;
  GLuint secondary_field_index = 0;
};

struct PackedVaryingRegister {
  unsigned int SortOrder() const { return row * 4 + column; }
  bool operator<(const PackedVaryingRegister& other) const {
    return SortOrder() < other.SortOrder();
  }

  raw_ptr<const PackedVarying> packed = nullptr;
  unsigned int array_index = 0;
  unsigned int row_index = 0;
  unsigned int row = 0;
  unsigned int column = 0;
};

bool CompareShaderVar(const sh::ShaderVariable& x,
                      const sh::ShaderVariable& y) {
  if (x.type == y.type) {
    return x.getArraySizeProduct() > y.getArraySizeProduct();
  }
  if (x.type == GL_NONE) {
    return false;
  }
  if (y.type == GL_NONE) {
    return true;
  }
  return VariableSortOrder(x.type) < VariableSortOrder(y.type);
}

bool ComparePackedVarying(const PackedVarying& x, const PackedVarying& y) {
  sh::ShaderVariable vx;
  sh::ShaderVariable vy;
  const sh::ShaderVariable* px = &x.Varying();
  const sh::ShaderVariable* py = &y.Varying();
  if (x.IsTransformFeedbackArrayElement()) {
    vx = *px;
    vx.arraySizes.clear();
    px = &vx;
  }
  if (y.IsTransformFeedbackArrayElement()) {
    vy = *py;
    vy.arraySizes.clear();
    py = &vy;
  }
  if (x.IsStructField() != y.IsStructField()) {
    return x.IsStructField();
  }
  if (x.IsStructField() && x.ParentStructName() != y.ParentStructName()) {
    return x.ParentStructName() < y.ParentStructName();
  }
  if (!x.IsTransformFeedbackArrayElement() &&
      !y.IsTransformFeedbackArrayElement() && x.array_index != y.array_index) {
    return x.array_index < y.array_index;
  }
  if (x.field_index != y.field_index) {
    return x.field_index < y.field_index;
  }
  if (x.secondary_field_index != y.secondary_field_index) {
    return x.secondary_field_index < y.secondary_field_index;
  }
  return CompareShaderVar(*px, *py);
}

bool InterfaceVariablesMatch(const sh::ShaderVariable& front,
                             const sh::ShaderVariable& back) {
  if (back.location != -1 && back.location == front.location) {
    return true;
  }
  return back.name == front.name && back.location == front.location;
}

bool ShouldSkipPackedVarying(const sh::ShaderVariable& varying) {
  return varying.name == "gl_Position" || varying.name == "gl_ClipDistance" ||
         varying.name == "gl_CullDistance";
}

// "name[1]" as "name" and its subscripts.
std::string ParseResourceName(const std::string& name,
                              std::vector<unsigned int>* subscripts) {
  std::string base = name;
  subscripts->clear();
  while (base.ends_with("]")) {
    const size_t open = base.rfind('[');
    unsigned int index = 0;
    if (open == std::string::npos ||
        !base::StringToUint(
            std::string_view(base).substr(open + 1, base.size() - open - 2),
            &index)) {
      break;
    }
    subscripts->insert(subscripts->begin(), index);
    base.resize(open);
  }
  return base;
}

class VaryingPacking {
 public:
  bool CollectAndPack(unsigned int max_varying_vectors,
                      const std::vector<ProgramVaryingRef>& merged,
                      const std::vector<std::string>& tf_varyings) {
    std::set<std::string> unique_vertex_names;
    std::set<std::string> unique_fragment_names;
    const auto names = [&](Stage stage) -> std::set<std::string>& {
      return stage == Stage::kVertex ? unique_vertex_names
                                     : unique_fragment_names;
    };
    for (const ProgramVaryingRef& ref : merged) {
      const sh::ShaderVariable* input = ref.front;
      const sh::ShaderVariable* output = ref.back;
      const bool active_builtin_input =
          input && input->isBuiltIn() && input->active;
      const bool active_builtin_output =
          output && output->isBuiltIn() && output->active;
      const bool matched_static_use = input && output && output->staticUse;
      if (matched_static_use || active_builtin_input || active_builtin_output) {
        const sh::ShaderVariable* varying = output ? output : input;
        if (!ShouldSkipPackedVarying(*varying)) {
          CollectVarying(*varying, ref, names);
          continue;
        }
      }
      if (!input) {
        continue;
      }
      for (const std::string& tf_varying : tf_varyings) {
        CollectTransformFeedbackVarying(tf_varying, ref, names);
      }
    }
    std::sort(packed_.begin(), packed_.end(), ComparePackedVarying);

    register_map_.assign(max_varying_vectors, {});
    for (const PackedVarying& packed : packed_) {
      if (!Pack(packed)) {
        return false;
      }
    }
    std::sort(registers_.begin(), registers_.end());
    return true;
  }

  const std::vector<PackedVaryingRegister>& registers() const {
    return registers_;
  }
  unsigned int max_semantic_index() const {
    return static_cast<unsigned int>(registers_.size());
  }

 private:
  template <typename NamesOf>
  void CollectUserVarying(const ProgramVaryingRef& ref, NamesOf& names) {
    const sh::ShaderVariable* input = ref.front;
    const sh::ShaderVariable* output = ref.back;
    PackedVarying& packed = packed_.emplace_back();
    packed.front = {input, ref.front_stage, {}};
    packed.back = {output, ref.back_stage, {}};
    packed.interpolation = input ? input->interpolation : output->interpolation;
    if (input && !input->isBuiltIn()) {
      names(ref.front_stage).insert(packed.FullName(ref.front_stage));
    }
    if (output && !output->isBuiltIn()) {
      names(ref.back_stage).insert(packed.FullName(ref.back_stage));
    }
  }

  template <typename NamesOf>
  void CollectUserVaryingField(const ProgramVaryingRef& ref,
                               GLuint array_index,
                               GLuint field_index,
                               GLuint secondary_field_index,
                               NamesOf& names) {
    const sh::ShaderVariable* input = ref.front;
    const sh::ShaderVariable* output = ref.back;
    const sh::ShaderVariable* front_field =
        input ? &input->fields[field_index] : nullptr;
    const sh::ShaderVariable* back_field =
        output ? &output->fields[field_index] : nullptr;
    if (secondary_field_index != GL_INVALID_INDEX) {
      front_field =
          front_field ? &front_field->fields[secondary_field_index] : nullptr;
      back_field =
          back_field ? &back_field->fields[secondary_field_index] : nullptr;
    }
    PackedVarying& packed = packed_.emplace_back();
    packed.front = {front_field, ref.front_stage, {}};
    packed.back = {back_field, ref.back_stage, {}};
    if (input) {
      packed.front.parent_struct_name = input->name;
    }
    if (output) {
      packed.back.parent_struct_name = output->name;
    }
    packed.interpolation = input ? input->interpolation : output->interpolation;
    packed.array_index = array_index;
    packed.field_index = field_index;
    packed.secondary_field_index =
        secondary_field_index == GL_INVALID_INDEX ? 0 : secondary_field_index;
    if (input) {
      names(ref.front_stage).insert(packed.FullName(ref.front_stage));
    }
    if (output) {
      names(ref.back_stage).insert(packed.FullName(ref.back_stage));
    }
  }

  void CollectUserVaryingTransformFeedback(const ProgramVaryingRef& ref,
                                           size_t subscript) {
    PackedVarying& packed = packed_.emplace_back();
    packed.front = {ref.front, ref.front_stage, {}};
    packed.back = {nullptr, ref.back_stage, {}};
    packed.interpolation = ref.front->interpolation;
    packed.array_index = static_cast<GLuint>(subscript);
    packed.is_transform_feedback = true;
  }

  void CollectUserVaryingFieldTransformFeedback(const ProgramVaryingRef& ref,
                                                const sh::ShaderVariable& field,
                                                GLuint field_index,
                                                GLuint secondary_field_index) {
    const sh::ShaderVariable* front_field =
        secondary_field_index == GL_INVALID_INDEX
            ? &field
            : &field.fields[secondary_field_index];
    PackedVarying& packed = packed_.emplace_back();
    packed.front = {front_field, ref.front_stage, ref.front->name};
    packed.back = {nullptr, ref.back_stage, {}};
    packed.interpolation = ref.front->interpolation;
    packed.field_index = field_index;
    packed.secondary_field_index =
        secondary_field_index == GL_INVALID_INDEX ? 0 : secondary_field_index;
  }

  template <typename NamesOf>
  void CollectVarying(const sh::ShaderVariable& varying,
                      const ProgramVaryingRef& ref,
                      NamesOf& names) {
    if (!varying.isStruct()) {
      CollectUserVarying(ref, names);
      return;
    }
    const std::vector<unsigned int>& sizes =
        ref.front ? ref.front->arraySizes : ref.back->arraySizes;
    const bool is_array = !sizes.empty();
    const GLuint array_size = is_array ? sizes[0] : 1;
    for (GLuint array_index = 0; array_index < array_size; ++array_index) {
      const GLuint effective_index = is_array ? array_index : GL_INVALID_INDEX;
      for (GLuint field_index = 0; field_index < varying.fields.size();
           ++field_index) {
        const sh::ShaderVariable& field = varying.fields[field_index];
        if (ShouldSkipPackedVarying(field)) {
          continue;
        }
        if (field.isStruct()) {
          const unsigned int repeats =
              field.isArray() ? field.arraySizes[0] : 1;
          for (unsigned int repeat = 0; repeat < repeats; ++repeat) {
            for (GLuint nested = 0; nested < field.fields.size(); ++nested) {
              CollectUserVaryingField(ref, effective_index, field_index, nested,
                                      names);
            }
          }
        } else {
          CollectUserVaryingField(ref, effective_index, field_index,
                                  GL_INVALID_INDEX, names);
        }
      }
    }
    if (ref.front) {
      names(ref.front_stage).insert(ref.front->name);
    }
    if (ref.back) {
      names(ref.back_stage).insert(ref.back->name);
    }
  }

  template <typename NamesOf>
  void CollectTransformFeedbackVarying(const std::string& tf_varying,
                                       const ProgramVaryingRef& ref,
                                       NamesOf& names) {
    const sh::ShaderVariable* input = ref.front;
    std::vector<unsigned int> subscripts;
    const std::string base_name = ParseResourceName(tf_varying, &subscripts);
    std::set<std::string>& front_names = names(ref.front_stage);
    if (front_names.contains(tf_varying) || front_names.contains(base_name) ||
        (input->isStruct() && front_names.contains(input->name))) {
      return;
    }
    if (input->isStruct()) {
      GLuint found_index = 0;
      if (!input->findField(base_name, &found_index)) {
        return;
      }
      // Capturing one field of a struct packs every field of it.
      for (GLuint field_index = 0; field_index < input->fields.size();
           ++field_index) {
        const sh::ShaderVariable& field = input->fields[field_index];
        if (ShouldSkipPackedVarying(field)) {
          continue;
        }
        if (field.isStruct()) {
          const unsigned int repeats =
              field.isArray() ? field.arraySizes[0] : 1;
          for (unsigned int repeat = 0; repeat < repeats; ++repeat) {
            for (GLuint nested = 0; nested < field.fields.size(); ++nested) {
              CollectUserVaryingFieldTransformFeedback(ref, field, field_index,
                                                       nested);
            }
          }
        } else {
          CollectUserVaryingFieldTransformFeedback(ref, field, field_index,
                                                   GL_INVALID_INDEX);
        }
      }
      front_names.insert(tf_varying);
      front_names.insert(input->name);
    } else if (base_name == input->name) {
      const size_t subscript =
          subscripts.empty() ? GL_INVALID_INDEX : subscripts.back();
      if (!tf_varying.starts_with("gl_")) {
        CollectUserVaryingTransformFeedback(ref, subscript);
        front_names.insert(tf_varying);
      }
    }
  }

  bool IsRegisterRangeFree(unsigned int row,
                           unsigned int column,
                           unsigned int rows,
                           unsigned int columns) const {
    if (row + rows > register_map_.size()) {
      return false;
    }
    for (unsigned int r = 0; r < rows; ++r) {
      for (unsigned int c = 0; c < columns; ++c) {
        if (register_map_[row + r][column + c]) {
          return false;
        }
      }
    }
    return true;
  }

  void Insert(unsigned int row,
              unsigned int column,
              unsigned int columns,
              const PackedVarying& packed) {
    const sh::ShaderVariable& varying = packed.Varying();
    const unsigned int rows = static_cast<unsigned int>(
        VariableRowCount(TransposeMatrixType(varying.type)));
    PackedVaryingRegister info;
    info.packed = &packed;
    info.column = column;
    const unsigned int elements = packed.BasicTypeElementCount();
    for (unsigned int element = 0; element < elements; ++element) {
      if (packed.IsTransformFeedbackArrayElement() &&
          element != packed.array_index) {
        continue;
      }
      for (unsigned int varying_row = 0; varying_row < rows; ++varying_row) {
        info.row = row + (element * rows) + varying_row;
        info.row_index = varying_row;
        info.array_index = element;
        if (!varying.isBuiltIn()) {
          registers_.push_back(info);
        }
        for (unsigned int c = 0; c < columns; ++c) {
          register_map_[info.row][column + c] = true;
        }
      }
    }
  }

  // GLSL ES 1.00.17 appendix A section 7 and GLSL ES 3.00.4 section 11, with
  // WebGL's rule that a mat2 takes two whole rows, and ANGLE's that a struct's
  // field takes whole rows, since it keeps a struct's fields in consecutive
  // rows.
  bool Pack(const PackedVarying& packed) {
    const sh::ShaderVariable& varying = packed.Varying();
    const GLenum transposed = TransposeMatrixType(varying.type);
    unsigned int rows = static_cast<unsigned int>(VariableRowCount(transposed));
    unsigned int columns =
        static_cast<unsigned int>(VariableColumnCount(transposed));
    if (varying.type == GL_FLOAT_MAT2 || packed.IsStructField()) {
      columns = 4;
    }
    rows *= packed.IsTransformFeedbackArrayElement()
                ? 1
                : packed.BasicTypeElementCount();
    const unsigned int max_rows =
        static_cast<unsigned int>(register_map_.size());
    if (rows > max_rows) {
      return false;
    }
    if (columns >= 2 && columns <= 4) {
      for (unsigned int row = 0; row <= max_rows - rows; ++row) {
        if (IsRegisterRangeFree(row, 0, rows, columns)) {
          Insert(row, 0, columns, packed);
          return true;
        }
      }
      if (columns == 2) {
        for (unsigned int r = max_rows - rows + 1; r-- >= 1;) {
          if (IsRegisterRangeFree(r, 2, rows, 2)) {
            Insert(r, 2, columns, packed);
            return true;
          }
        }
      }
      return false;
    }

    std::array<unsigned int, 4> contiguous = {};
    std::array<unsigned int, 4> best_contiguous = {};
    std::array<unsigned int, 4> total = {};
    for (unsigned int row = 0; row < max_rows; ++row) {
      for (unsigned int column = 0; column < 4; ++column) {
        if (register_map_[row][column]) {
          contiguous[column] = 0;
        } else {
          contiguous[column]++;
          total[column]++;
          best_contiguous[column] =
              std::max(best_contiguous[column], contiguous[column]);
        }
      }
    }
    unsigned int best_column = 0;
    for (unsigned int column = 1; column < 4; ++column) {
      if (best_contiguous[column] >= rows &&
          (best_contiguous[best_column] < rows ||
           total[column] < total[best_column])) {
        best_column = column;
      }
    }
    if (best_contiguous[best_column] < rows) {
      return false;
    }
    for (unsigned int row = 0; row < max_rows; ++row) {
      if (!IsRegisterRangeFree(row, best_column, rows, 1)) {
        continue;
      }
      for (unsigned int index = 0; index < rows; ++index) {
        PackedVaryingRegister info;
        info.packed = &packed;
        info.row = row + index;
        info.column = best_column;
        info.array_index = packed.IsTransformFeedbackArrayElement()
                               ? packed.array_index
                               : index;
        info.row_index = 0;
        if (!varying.isBuiltIn()) {
          registers_.push_back(info);
        }
        register_map_[row + index][best_column] = true;
      }
      break;
    }
    return true;
  }

  std::vector<PackedVarying> packed_;
  std::vector<std::array<bool, 4>> register_map_;
  std::vector<PackedVaryingRegister> registers_;
};

std::vector<ProgramVaryingRef> MergedVaryings(
    const Direct3D11Shader& vertex,
    const Direct3D11Shader& fragment) {
  std::vector<ProgramVaryingRef> merged;
  for (const sh::ShaderVariable& output : vertex.output_varyings) {
    merged.push_back({.front = &output, .front_stage = Stage::kVertex});
  }
  for (const sh::ShaderVariable& input : fragment.input_varyings) {
    const auto found =
        std::ranges::find_if(merged, [&input](const ProgramVaryingRef& ref) {
          return ref.front && ref.front_stage == Stage::kVertex &&
                 InterfaceVariablesMatch(*ref.front, input);
        });
    if (found != merged.end()) {
      found->back = &input;
      found->back_stage = Stage::kFragment;
    } else {
      merged.push_back({.back = &input, .back_stage = Stage::kFragment});
    }
  }
  return merged;
}

// The built-in varyings of ANGLE's Direct3D backend.

struct BuiltinVarying {
  std::string Str() const {
    return system_value ? semantic : semantic + xrio::Str(index_or_size);
  }
  void EnableSystem(const std::string& value, unsigned int size = 0) {
    enabled = true;
    semantic = value;
    system_value = true;
    index_or_size = size;
  }
  void Enable(const std::string& value, unsigned int index) {
    enabled = true;
    semantic = value;
    index_or_size = index;
  }

  bool enabled = false;
  std::string semantic;
  unsigned int index_or_size = 0;
  bool system_value = false;
};

struct BuiltinInfo {
  BuiltinVarying dx_position;
  BuiltinVarying gl_position;
  BuiltinVarying gl_clip_distance;
  BuiltinVarying gl_cull_distance;
  BuiltinVarying gl_frag_coord;
  BuiltinVarying gl_point_coord;
  BuiltinVarying gl_point_size;
  BuiltinVarying gl_view_id;
  BuiltinVarying gl_layer;
};

// What ANGLE's ProgramD3DMetadata answers for a WebGL program on a current
// Windows GPU, which selects the view in the vertex shader.
struct Metadata {
  ShaderFlags vertex;
  ShaderFlags fragment;
  int shader_version = 100;
};

BuiltinInfo Builtins(Stage stage,
                     const Metadata& metadata,
                     const VaryingPacking& packing) {
  const std::string user_semantic = "TEXCOORD";
  unsigned int reserved = packing.max_semantic_index();
  BuiltinInfo builtins;
  builtins.dx_position.EnableSystem("SV_Position");
  // ANGLE keeps gl_Position for transform feedback in every program.
  builtins.gl_position.Enable(user_semantic, reserved++);
  if (metadata.vertex.clip_distance_size) {
    builtins.gl_clip_distance.EnableSystem("SV_ClipDistance",
                                           metadata.vertex.clip_distance_size);
  }
  if (metadata.vertex.cull_distance_size) {
    builtins.gl_cull_distance.EnableSystem("SV_CullDistance",
                                           metadata.vertex.cull_distance_size);
  }
  if (metadata.fragment.uses_frag_coord) {
    builtins.gl_frag_coord.Enable(user_semantic, reserved++);
  }
  if (metadata.fragment.uses_point_coord) {
    builtins.gl_point_coord.Enable(user_semantic, reserved++);
  }
  if (metadata.vertex.has_multiview_enabled) {
    builtins.gl_view_id.Enable(user_semantic, reserved++);
    if (stage == Stage::kVertex || stage == Stage::kGeometry) {
      builtins.gl_layer.EnableSystem("SV_RenderTargetArrayIndex");
    }
  }
  if (metadata.vertex.uses_point_size) {
    builtins.gl_point_size.EnableSystem("PSIZE");
  }
  return builtins;
}

void ComponentTypeString(std::ostringstream& stream,
                         GLenum component_type,
                         int count) {
  switch (component_type) {
    case GL_UNSIGNED_INT:
      stream << "uint";
      break;
    case GL_INT:
      stream << "int";
      break;
    case GL_UNSIGNED_NORMALIZED:
    case GL_SIGNED_NORMALIZED:
    case GL_FLOAT:
      stream << "float";
      break;
    default:
      stream << "not-component-type";
      break;
  }
  if (count > 1) {
    stream << count;
  }
}

const char* MatrixTypeString(GLenum type) {
  switch (type) {
    case GL_FLOAT_MAT2:
      return "float2x2";
    case GL_FLOAT_MAT3:
      return "float3x3";
    case GL_FLOAT_MAT4:
      return "float4x4";
    case GL_FLOAT_MAT2x3:
      return "float2x3";
    case GL_FLOAT_MAT3x2:
      return "float3x2";
    case GL_FLOAT_MAT2x4:
      return "float2x4";
    case GL_FLOAT_MAT4x2:
      return "float4x2";
    case GL_FLOAT_MAT3x4:
      return "float3x4";
    case GL_FLOAT_MAT4x3:
      return "float4x3";
    default:
      return "not-matrix-type";
  }
}

void TypeString(std::ostringstream& stream, GLenum type) {
  if (IsMatrixType(type)) {
    stream << MatrixTypeString(type);
    return;
  }
  ComponentTypeString(stream, VariableComponentType(type),
                      VariableComponentCount(type));
}

void WriteArrayString(std::ostringstream& stream, unsigned int index) {
  if (index == UINT_MAX) {
    return;
  }
  stream << "[" << index << "]";
}

void VaryingLinkHlsl(const VaryingPacking& packing,
                     const BuiltinInfo& builtins,
                     FragDepthUsage frag_depth_usage,
                     std::ostringstream& hlsl) {
  hlsl << "{\n";
  hlsl << "    ";
  if (frag_depth_usage == FragDepthUsage::kGreater ||
      frag_depth_usage == FragDepthUsage::kLess) {
    hlsl << "centroid ";
  }
  hlsl << "float4 dx_Position : " << builtins.dx_position.Str() << ";\n";
  if (builtins.gl_position.enabled) {
    hlsl << "    float4 gl_Position : " << builtins.gl_position.Str() << ";\n";
  }
  const auto distances = [&hlsl](const BuiltinVarying& builtin,
                                 std::string_view name) {
    if (!builtin.enabled) {
      return;
    }
    for (unsigned int i = 0; i < (builtin.index_or_size + 3) >> 2; i++) {
      const unsigned int size = std::min(builtin.index_or_size - 4u * i, 4u);
      hlsl << "    float" << (size == 1 ? "" : Str(size)) << " " << name << i
           << " : " << builtin.Str() << i << ";\n";
    }
  };
  distances(builtins.gl_clip_distance, "gl_ClipDistance");
  distances(builtins.gl_cull_distance, "gl_CullDistance");
  if (builtins.gl_frag_coord.enabled) {
    hlsl << "    float4 gl_FragCoord : " << builtins.gl_frag_coord.Str()
         << ";\n";
  }
  if (builtins.gl_point_coord.enabled) {
    hlsl << "    float2 gl_PointCoord : " << builtins.gl_point_coord.Str()
         << ";\n";
  }
  if (builtins.gl_point_size.enabled) {
    hlsl << "    float gl_PointSize : " << builtins.gl_point_size.Str()
         << ";\n";
  }
  if (builtins.gl_view_id.enabled) {
    hlsl << "    nointerpolation uint gl_ViewID_OVR : "
         << builtins.gl_view_id.Str() << ";\n";
  }
  const auto& registers = packing.registers();
  for (size_t index = 0; index < registers.size(); ++index) {
    const PackedVaryingRegister& info = registers[index];
    switch (info.packed->interpolation) {
      case sh::INTERPOLATION_SMOOTH:
        hlsl << "    ";
        break;
      case sh::INTERPOLATION_FLAT:
        hlsl << "    nointerpolation ";
        break;
      case sh::INTERPOLATION_NOPERSPECTIVE:
        hlsl << "    noperspective ";
        break;
      case sh::INTERPOLATION_CENTROID:
        hlsl << "    centroid ";
        break;
      case sh::INTERPOLATION_SAMPLE:
        hlsl << "    sample ";
        break;
      case sh::INTERPOLATION_NOPERSPECTIVE_CENTROID:
        hlsl << "    noperspective centroid ";
        break;
      case sh::INTERPOLATION_NOPERSPECTIVE_SAMPLE:
        hlsl << "    noperspective sample ";
        break;
    }
    const GLenum transposed = TransposeMatrixType(info.packed->Varying().type);
    ComponentTypeString(hlsl, VariableComponentType(transposed),
                        VariableColumnCount(transposed));
    hlsl << " v" << index << " : TEXCOORD" << index << ";\n";
  }
  if (builtins.gl_layer.enabled) {
    hlsl << "    nointerpolation uint gl_Layer : " << builtins.gl_layer.Str()
         << ";\n";
  }
  hlsl << "};\n";
}

std::string ClipDistanceOutput(unsigned int size) {
  std::string text = "    output.gl_ClipDistance0 = (clipDistancesEnabled & ";
  switch (size) {
    case 1:
      text += "1) ? (float)gl_ClipDistance : 0;\n";
      break;
    case 2:
      text += "int2(1, 2)) ? (float2)gl_ClipDistance : 0;\n";
      break;
    case 3:
      text += "int3(1, 2, 4)) ? (float3)gl_ClipDistance : 0;\n";
      break;
    default:
      text += "int4(1, 2, 4, 8)) ? (float4)gl_ClipDistance : 0;\n";
      break;
  }
  if (size > 4) {
    text += "    output.gl_ClipDistance1 = (clipDistancesEnabled & ";
    switch (size) {
      case 5:
        text += "16) ? gl_ClipDistance[4] : 0;\n";
        break;
      case 6:
        text += "int2(16, 32)) ? ((float2[3])gl_ClipDistance)[2] : 0;\n";
        break;
      case 7:
        text +=
            "int3(16, 32, 64)) ? float3(gl_ClipDistance[4], "
            "gl_ClipDistance[5], gl_ClipDistance[6]) : 0;\n";
        break;
      case 8:
        text +=
            "int4(16, 32, 64, 128)) ? ((float4[2])gl_ClipDistance)[1] : 0;\n";
        break;
    }
  }
  return text;
}

std::string CullDistanceOutput(unsigned int size) {
  std::string text = "    output.gl_CullDistance0 = ";
  switch (size) {
    case 1:
      text += "(float)gl_CullDistance;\n";
      break;
    case 2:
      text += "(float2)gl_CullDistance;\n";
      break;
    case 3:
      text += "(float3)gl_CullDistance;\n";
      break;
    default:
      text += "(float4)gl_CullDistance;\n";
      break;
  }
  if (size > 4) {
    text += "    output.gl_CullDistance1 = ";
    switch (size) {
      case 5:
        text += "gl_CullDistance[4];\n";
        break;
      case 6:
        text += "((float2[3])gl_CullDistance)[2];\n";
        break;
      case 7:
        text +=
            "float3(gl_CullDistance[4], gl_CullDistance[5], "
            "gl_CullDistance[6]);\n";
        break;
      case 8:
        text += "((float4[2])gl_CullDistance)[1];\n";
        break;
    }
  }
  return text;
}

// The pixel shader's copy of its clip or cull distances from its input.
std::string DistanceInput(std::string_view name, unsigned int size) {
  std::string text;
  switch (size) {
    case 1:
      text = base::StrCat({"    (float)", name, " = input.", name, "0;\n"});
      break;
    case 2:
      text = base::StrCat({"    (float2)", name, " = input.", name, "0;\n"});
      break;
    case 3:
      text = base::StrCat({"    (float3)", name, " = input.", name, "0;\n"});
      break;
    default:
      text = base::StrCat({"    (float4)", name, " = input.", name, "0;\n"});
      break;
  }
  switch (size) {
    case 5:
      base::StrAppend(&text, {"    ", name, "[4] = input.", name, "1;\n"});
      break;
    case 6:
      base::StrAppend(
          &text, {"    ((float2[3])", name, ")[2] = input.", name, "1;\n"});
      break;
    case 7:
      base::StrAppend(&text, {"    ", name, "[4] = input.", name, "1.x;\n",
                              "    ", name, "[5] = input.", name, "1.y;\n",
                              "    ", name, "[6] = input.", name, "1.z;\n"});
      break;
    case 8:
      base::StrAppend(
          &text, {"    ((float4[2])", name, ")[1] = input.", name, "1;\n"});
      break;
  }
  return text;
}

struct LinkHlsl {
  std::string vertex;
  std::string pixel;
};

LinkHlsl ShaderLinkHlsl(const Direct3D11Shader& vertex_shader,
                        const Direct3D11Shader& fragment_shader,
                        const Metadata& metadata,
                        const VaryingPacking& packing,
                        const BuiltinInfo& vertex_builtins,
                        const BuiltinInfo& pixel_builtins) {
  std::ostringstream vertex_stream;
  vertex_stream << "struct VS_OUTPUT\n";
  VaryingLinkHlsl(packing, vertex_builtins, FragDepthUsage::kUnused,
                  vertex_stream);

  std::ostringstream generate_output;
  generate_output << "VS_OUTPUT generateOutput(VS_INPUT input)\n"
                  << "{\n"
                  << "    VS_OUTPUT output;\n";
  if (vertex_builtins.gl_position.enabled) {
    generate_output << "    output.gl_Position = gl_Position;\n";
  }
  if (vertex_builtins.gl_clip_distance.enabled) {
    generate_output << ClipDistanceOutput(
        vertex_builtins.gl_clip_distance.index_or_size);
  }
  if (vertex_builtins.gl_cull_distance.enabled) {
    generate_output << CullDistanceOutput(
        vertex_builtins.gl_cull_distance.index_or_size);
  }
  if (vertex_builtins.gl_view_id.enabled) {
    generate_output << "    output.gl_ViewID_OVR = ViewID_OVR;\n";
  }
  if (metadata.vertex.has_multiview_enabled) {
    generate_output << "    output.gl_Layer = ViewID_OVR;\n";
  }
  generate_output << "    output.dx_Position.x = gl_Position.x;\n";
  generate_output
      << "    output.dx_Position.y = clipControlOrigin * gl_Position.y;\n";
  generate_output
      << "    if (clipControlZeroToOne)\n"
      << "    {\n"
      << "        output.dx_Position.z = gl_Position.z;\n"
      << "    } else {\n"
      << "        output.dx_Position.z = (gl_Position.z + gl_Position.w) * "
         "0.5;\n"
      << "    }\n";
  generate_output << "    output.dx_Position.w = gl_Position.w;\n";
  if (vertex_builtins.gl_point_size.enabled) {
    generate_output << "    output.gl_PointSize = gl_PointSize;\n";
  }
  if (vertex_builtins.gl_frag_coord.enabled) {
    generate_output << "    output.gl_FragCoord = gl_Position;\n";
  }
  const auto& registers = packing.registers();
  for (size_t index = 0; index < registers.size(); ++index) {
    const PackedVaryingRegister& info = registers[index];
    const PackedVarying& packed = *info.packed;
    const sh::ShaderVariable& varying = *packed.front.varying;
    generate_output << "    output.v" << index << " = ";
    if (packed.IsStructField()) {
      generate_output << Decorate(packed.front.parent_struct_name) << ".";
    }
    generate_output << Decorate(varying.name);
    if (varying.isArray()) {
      WriteArrayString(generate_output, info.array_index);
    }
    if (VariableRowCount(varying.type) > 1) {
      WriteArrayString(generate_output, info.row_index);
    }
    generate_output << ";\n";
  }
  if (metadata.fragment.uses_point_coord) {
    generate_output << "\n"
                       "    output.gl_PointCoord = float2(0.5, 0.5);\n";
  }
  generate_output << "\n"
                     "    return output;\n"
                     "}";

  std::string vertex_source = vertex_shader.hlsl;
  ReplaceFirst(vertex_source, kMainPrologueStub,
               "    initAttributes(input);\n");
  ReplaceFirst(vertex_source, kVertexOutputStub, generate_output.str());
  vertex_stream << vertex_source;

  std::ostringstream pixel_stream;
  pixel_stream << "struct PS_INPUT\n";
  VaryingLinkHlsl(packing, pixel_builtins, metadata.fragment.frag_depth_usage,
                  pixel_stream);
  pixel_stream << "\n";

  std::ostringstream prologue;
  const ShaderFlags& fragment = metadata.fragment;
  if (fragment.uses_view_id) {
    prologue << "    ViewID_OVR = input.gl_ViewID_OVR;\n";
  }
  if (pixel_builtins.gl_frag_coord.enabled) {
    prologue << "    float rhw = 1.0 / input.gl_FragCoord.w;\n";
    prologue
        << "    gl_FragCoord.x = input.dx_Position.x - dx_FragCoordOffset.x;\n"
        << "    gl_FragCoord.y = input.dx_Position.y - dx_FragCoordOffset.y;\n";
    prologue << "    gl_FragCoord.z = input.dx_Position.z;\n";
    prologue << "    gl_FragCoord.w = rhw;\n";
  }
  if (pixel_builtins.gl_point_coord.enabled) {
    prologue << "    gl_PointCoord.x = input.gl_PointCoord.x;\n"
             << "    gl_PointCoord.y = 1.0 - input.gl_PointCoord.y;\n";
  }
  if (fragment.uses_front_facing) {
    prologue << "    gl_FrontFacing = isFrontFace;\n";
  }
  bool declare_sample_id = false;
  if (fragment.uses_sample_id) {
    declare_sample_id = true;
    prologue << "    gl_SampleID = sampleID;\n";
  }
  if (fragment.uses_sample_position) {
    declare_sample_id = true;
    prologue
        << "    gl_SamplePosition = GetRenderTargetSamplePosition(sampleID) + "
           "0.5;\n";
  }
  if (fragment.clip_distance_size) {
    prologue << DistanceInput("gl_ClipDistance",
                              pixel_builtins.gl_clip_distance.index_or_size);
  }
  if (fragment.cull_distance_size) {
    prologue << DistanceInput("gl_CullDistance",
                              pixel_builtins.gl_cull_distance.index_or_size);
  }
  bool uses_sample_interpolation = false;
  for (size_t index = 0; index < registers.size(); ++index) {
    const PackedVaryingRegister& info = registers[index];
    const PackedVarying& packed = *info.packed;
    if (packed.VertexOnly()) {
      continue;
    }
    const sh::ShaderVariable& varying = *packed.back.varying;
    if (!varying.active) {
      continue;
    }
    if (packed.interpolation == sh::INTERPOLATION_SAMPLE ||
        packed.interpolation == sh::INTERPOLATION_NOPERSPECTIVE_SAMPLE) {
      uses_sample_interpolation = true;
    }
    prologue << "    ";
    if (packed.IsStructField()) {
      prologue << Decorate(packed.back.parent_struct_name) << ".";
    }
    prologue << Decorate(varying.name);
    if (varying.isArray()) {
      WriteArrayString(prologue, info.array_index);
    }
    const GLenum transposed = TransposeMatrixType(varying.type);
    if (VariableRowCount(transposed) > 1) {
      WriteArrayString(prologue, info.row_index);
    }
    prologue << " = input.v" << index;
    switch (VariableColumnCount(transposed)) {
      case 1:
        prologue << ".x";
        break;
      case 2:
        prologue << ".xy";
        break;
      case 3:
        prologue << ".xyz";
        break;
      default:
        break;
    }
    prologue << ";\n";
  }
  if (fragment.uses_sample_mask_in) {
    declare_sample_id = declare_sample_id || uses_sample_interpolation;
    prologue << "    gl_SampleMaskIn[0] = "
             << (declare_sample_id ? "1 << sampleID" : "sampleMaskIn") << ";\n";
  }

  std::string pixel_source = fragment_shader.hlsl;
  std::ostringstream parameters;
  parameters << "PS_INPUT input";
  if (fragment.uses_front_facing) {
    parameters << ", bool isFrontFace : SV_IsFrontFace";
  }
  if (declare_sample_id) {
    parameters << ", uint sampleID : SV_SampleIndex";
  } else if (fragment.uses_sample_mask_in) {
    parameters << ", uint sampleMaskIn : SV_Coverage";
  }
  ReplaceFirst(pixel_source, kPixelMainParametersStub, parameters.str());
  ReplaceFirst(pixel_source, kMainPrologueStub, prologue.str());
  pixel_stream << pixel_source;

  return {vertex_stream.str(), pixel_stream.str()};
}

// The vertex shader for the input layout ANGLE assumes at link: a format of
// each attribute's own type per row, built-in attributes included, which
// Direct3D 11 reads without conversion. Attributes take the layout's entries
// in order, skipping built-ins, as ANGLE does.
std::string VertexShaderForInputLayout(
    const std::string& source,
    const std::vector<sh::ShaderVariable>& attributes) {
  std::vector<GLenum> layout;
  for (const sh::ShaderVariable& attribute : attributes) {
    if (attribute.type == GL_NONE) {
      continue;
    }
    const GLenum transposed = TransposeMatrixType(attribute.type);
    for (int row = 0; row < VariableRowCount(transposed); ++row) {
      layout.push_back(VariableComponentType(transposed));
    }
  }

  std::ostringstream struct_stream;
  std::ostringstream init_stream;
  struct_stream << "struct VS_INPUT\n"
                   "{\n";
  int semantic_index = 0;
  unsigned int input_index = 0;
  for (const sh::ShaderVariable& attribute : attributes) {
    if (attribute.name.empty()) {
      continue;
    }
    if (IsMatrixType(attribute.type)) {
      struct_stream << "    "
                    << MatrixTypeString(TransposeMatrixType(attribute.type));
    } else if (attribute.name == "gl_InstanceID" ||
               attribute.name == "gl_VertexID") {
      struct_stream << " uint";
    } else {
      struct_stream << "    ";
      ComponentTypeString(
          struct_stream,
          input_index < layout.size() ? layout[input_index] : GL_NONE,
          VariableComponentCount(attribute.type));
    }
    struct_stream << " " << Decorate(attribute.name) << " : ";
    if (attribute.name == "gl_InstanceID") {
      struct_stream << "SV_InstanceID";
    } else if (attribute.name == "gl_VertexID") {
      struct_stream << "SV_VertexID";
    } else {
      struct_stream << "TEXCOORD" << semantic_index;
      semantic_index += VariableRegisterCount(attribute.type);
    }
    struct_stream << ";\n";

    init_stream << "    " << Decorate(attribute.name) << " = ";
    if (IsMatrixType(attribute.type)) {
      init_stream << "transpose(input." << Decorate(attribute.name) << ")";
    } else {
      init_stream << "input." << Decorate(attribute.name);
    }
    if (attribute.name == "gl_VertexID") {
      init_stream << " + dx_VertexID";
    }
    init_stream << ";\n";
    if (!attribute.isBuiltIn()) {
      input_index += static_cast<unsigned int>(
          VariableRowCount(TransposeMatrixType(attribute.type)));
    }
  }
  struct_stream << "};\n"
                   "\n"
                   "void initAttributes(VS_INPUT input)\n"
                   "{\n"
                << init_stream.str() << "}\n";
  std::string hlsl = source;
  ReplaceFirst(hlsl, kVertexAttributesStub, struct_stream.str());
  return hlsl;
}

struct PixelShaderOutput {
  GLenum type = GL_NONE;
  std::string name;
  std::string source;
  size_t location = 0;
  size_t index = 0;
};

// The program's fragment outputs by location, as ANGLE's front end assigns
// them for a WebGL program, which binds none through the API.
struct OutputLocation {
  unsigned int array_index = 0;
  int variable = -1;
};

void AssignOutputLocations(const std::vector<sh::ShaderVariable>& outputs,
                           std::vector<OutputLocation>& primary,
                           std::vector<OutputLocation>& secondary) {
  const auto element_count = [](const sh::ShaderVariable& output) {
    return output.isArray() ? output.getOutermostArraySize() : 1u;
  };
  const auto used = [](const std::vector<OutputLocation>& locations,
                       unsigned int base, unsigned int count) {
    for (unsigned int location = base;
         location < base + count && location < locations.size(); ++location) {
      if (locations[location].variable != -1) {
        return true;
      }
    }
    return false;
  };
  const auto assign = [](std::vector<OutputLocation>& locations,
                         unsigned int base, unsigned int count, int variable) {
    if (base + count > locations.size()) {
      locations.resize(base + count);
    }
    for (unsigned int element = 0; element < count; ++element) {
      locations[base + element] = {element, variable};
    }
  };
  for (size_t index = 0; index < outputs.size(); ++index) {
    const sh::ShaderVariable& output = outputs[index];
    if (output.isBuiltIn() || output.location == -1) {
      continue;
    }
    assign(output.index == 1 ? secondary : primary,
           static_cast<unsigned int>(output.location), element_count(output),
           static_cast<int>(index));
  }
  for (size_t index = 0; index < outputs.size(); ++index) {
    const sh::ShaderVariable& output = outputs[index];
    if (output.isBuiltIn() || output.location != -1) {
      continue;
    }
    std::vector<OutputLocation>& locations =
        output.index == 1 ? secondary : primary;
    unsigned int base = 0;
    while (used(locations, base, element_count(output))) {
      base++;
    }
    assign(locations, base, element_count(output), static_cast<int>(index));
  }
}

std::vector<PixelShaderOutput> PixelShaderOutputKey(
    const Direct3D11LinkLimits& limits,
    const Metadata& metadata,
    const Direct3D11Shader& fragment,
    bool webgl2) {
  std::vector<PixelShaderOutput> key;
  // A WebGL 1 context is an OpenGL ES 2 one, which broadcasts gl_FragColor.
  const bool broadcast = metadata.fragment.uses_frag_color &&
                         metadata.fragment.uses_multiple_render_targets &&
                         !webgl2;
  if (metadata.shader_version < 300) {
    const unsigned int targets =
        broadcast || metadata.fragment.uses_multiple_render_targets
            ? limits.max_draw_buffers
            : 1;
    for (unsigned int target = 0; target < targets; target++) {
      key.push_back({.type = GL_FLOAT_VEC4,
                     .name = "gl_Color" + Str(target),
                     .source = broadcast ? std::string("gl_Color[0]")
                                         : "gl_Color[" + Str(target) + "]",
                     .location = target});
    }
    if (metadata.fragment.uses_secondary_color) {
      const unsigned int secondary_count = limits.max_dual_source_draw_buffers;
      for (unsigned int index = 0; index < secondary_count; index++) {
        key.push_back({.type = GL_FLOAT_VEC4,
                       .name = "gl_SecondaryColor" + Str(index),
                       .source = "gl_SecondaryColor[" + Str(index) + "]",
                       .location = index,
                       .index = 1});
      }
    }
    return key;
  }

  std::vector<OutputLocation> primary;
  std::vector<OutputLocation> secondary;
  AssignOutputLocations(fragment.output_variables, primary, secondary);
  const auto add = [&](const std::vector<OutputLocation>& locations,
                       size_t index) {
    for (size_t location = 0; location < locations.size(); ++location) {
      const OutputLocation& output_location = locations[location];
      if (output_location.variable == -1) {
        continue;
      }
      const sh::ShaderVariable& output =
          fragment.output_variables[output_location.variable];
      const std::string name = "out_" + output.name;
      key.push_back(
          {.type = output.type,
           .name = name +
                   (output.isArray() ? Str(output_location.array_index) : ""),
           .source = name + (output.isArray()
                                 ? "[" + Str(output_location.array_index) + "]"
                                 : ""),
           .location = location,
           .index = index});
    }
  };
  add(primary, 0);
  add(secondary, 1);
  return key;
}

std::string PixelShaderForOutputSignature(
    const std::string& source,
    const std::vector<PixelShaderOutput>& outputs,
    FragDepthUsage frag_depth_usage,
    bool uses_sample_mask) {
  // The output layout ANGLE assumes at link: the first output's location,
  // with each of its indices.
  std::vector<GLenum> layout;
  if (!outputs.empty()) {
    const size_t location = outputs[0].location;
    size_t max_index = 0;
    for (const PixelShaderOutput& output : outputs) {
      if (output.location == location) {
        max_index = std::max(max_index, output.index);
      }
    }
    layout.assign(max_index + 1,
                  GL_COLOR_ATTACHMENT0 + static_cast<GLenum>(location));
  }

  const char* depth_semantic =
      frag_depth_usage == FragDepthUsage::kLess      ? "SV_DepthLessEqual"
      : frag_depth_usage == FragDepthUsage::kGreater ? "SV_DepthGreaterEqual"
                                                     : "SV_Depth";
  std::ostringstream declaration;
  std::ostringstream copy;
  declaration << "struct PS_OUTPUT\n"
                 "{\n";
  size_t output_index = 0;
  for (size_t layout_index = 0; layout_index < layout.size(); ++layout_index) {
    const GLenum binding = layout[layout_index];
    if (binding == GL_NONE) {
      continue;
    }
    const size_t location = binding - GL_COLOR_ATTACHMENT0;
    output_index = layout_index > 0 && binding == layout[layout_index - 1]
                       ? output_index + 1
                       : 0;
    const auto found = std::ranges::find_if(
        outputs, [location, output_index](const PixelShaderOutput& output) {
          return output.location == location && output.index == output_index;
        });
    if (found == outputs.end()) {
      continue;
    }
    declaration << "    ";
    TypeString(declaration, found->type);
    declaration << " " << found->name << " : SV_TARGET" << layout_index
                << ";\n";
    copy << "    output." << found->name << " = " << found->source << ";\n";
  }
  if (frag_depth_usage != FragDepthUsage::kUnused) {
    declaration << "    float gl_Depth : " << depth_semantic << ";\n";
    copy << "    output.gl_Depth = gl_Depth; \n";
  }
  if (uses_sample_mask) {
    declaration << "    uint sampleMask : SV_Coverage;\n";
    copy << "    output.sampleMask = (dx_Misc & 1) ? gl_SampleMask[0] : "
            "0xFFFFFFFFu;\n";
  }
  declaration << "};\n"
                 "\n"
                 "PS_OUTPUT generateOutput()\n"
                 "{\n"
                 "    PS_OUTPUT output;\n"
              << copy.str()
              << "    return output;\n"
                 "}\n";
  std::string hlsl = source;
  ReplaceFirst(hlsl, kPixelOutputStub, declaration.str());
  return hlsl;
}

// The geometry shader ANGLE generates to draw points with gl_PointSize.
std::string PointSpriteGeometryShader(const Direct3D11LinkLimits& limits,
                                      const Metadata& metadata,
                                      const VaryingPacking& packing,
                                      const BuiltinInfo& vertex_builtins,
                                      const BuiltinInfo& geometry_builtins) {
  const bool multiview = metadata.vertex.has_multiview_enabled;
  std::ostringstream preamble;
  preamble << "struct GS_INPUT\n";
  VaryingLinkHlsl(packing, vertex_builtins, FragDepthUsage::kUnused, preamble);
  preamble << "\n"
              "struct GS_OUTPUT\n";
  VaryingLinkHlsl(packing, geometry_builtins, FragDepthUsage::kUnused,
                  preamble);
  preamble
      << "\n"
      << "void copyVertex(inout GS_OUTPUT output, GS_INPUT input, GS_INPUT "
         "flatinput)\n"
      << "{\n"
      << "    output.gl_Position = input.gl_Position;\n";
  if (vertex_builtins.gl_point_size.enabled) {
    preamble << "    output.gl_PointSize = input.gl_PointSize;\n";
  }
  if (multiview) {
    preamble << "    output.gl_ViewID_OVR = input.gl_ViewID_OVR;\n";
    preamble << "    output.gl_Layer = input.gl_Layer;\n";
  }
  const auto& registers = packing.registers();
  for (size_t index = 0; index < registers.size(); ++index) {
    preamble << "    output.v" << index << " = ";
    if (registers[index].packed->interpolation == sh::INTERPOLATION_FLAT) {
      preamble << "flat";
    }
    preamble << "input.v" << index << "; \n";
  }
  if (vertex_builtins.gl_frag_coord.enabled) {
    preamble << "    output.gl_FragCoord = input.gl_FragCoord;\n";
  }
  preamble << "#ifndef ANGLE_POINT_SPRITE_SHADER\n"
           << "    output.dx_Position = input.dx_Position;\n"
           << "#endif  // ANGLE_POINT_SPRITE_SHADER\n"
           << "}\n";
  const std::string preamble_string = preamble.str();
  const bool uses_point_coord =
      preamble_string.find("gl_PointCoord") != std::string::npos;

  std::ostringstream shader;
  shader << "cbuffer DriverConstants : register(b0)\n"
            "{\n";
  shader << "    float4 dx_ViewCoords : packoffset(c1);\n";
  shader << "};\n\n";
  shader << "#define ANGLE_POINT_SPRITE_SHADER\n"
            "\n"
            "static float2 pointSpriteCorners[] = \n"
            "{\n"
            "    float2( 0.5f, -0.5f),\n"
            "    float2( 0.5f,  0.5f),\n"
            "    float2(-0.5f, -0.5f),\n"
            "    float2(-0.5f,  0.5f)\n"
            "};\n"
            "\n"
            "static float2 pointSpriteTexcoords[] = \n"
            "{\n"
            "    float2(1.0f, 1.0f),\n"
            "    float2(1.0f, 0.0f),\n"
            "    float2(0.0f, 1.0f),\n"
            "    float2(0.0f, 0.0f)\n"
            "};\n"
            "\n"
            "static float minPointSize = "
         << static_cast<int>(limits.min_point_size)
         << ".0f;\n"
            "static float maxPointSize = "
         << static_cast<int>(limits.max_point_size) << ".0f;\n"
         << "\n";
  shader << preamble_string << "\n"
         << "[maxvertexcount(4)]\n"
         << "void main(point GS_INPUT input[1], ";
  shader << " inout TriangleStream<GS_OUTPUT> outStream)\n"
         << "{\n"
         << "    GS_OUTPUT output = (GS_OUTPUT)0;\n";
  shader << "    uint lastVertexIndex = 0;\n";
  shader << "    copyVertex(output, input[0], input[lastVertexIndex]);\n";
  shader << "\n"
            "    float4 dx_Position = input[0].dx_Position;\n"
            "    float gl_PointSize = clamp(input[0].gl_PointSize, "
            "minPointSize, maxPointSize);\n"
            "    float2 viewportScale = float2(1.0f / dx_ViewCoords.x, 1.0f / "
            "dx_ViewCoords.y) * dx_Position.w;\n";
  for (int corner = 0; corner < 4; corner++) {
    shader << "\n"
              "    output.dx_Position = dx_Position + "
              "float4(pointSpriteCorners["
           << corner << "] * viewportScale * gl_PointSize, 0.0f, 0.0f);\n";
    if (uses_point_coord) {
      shader << "    output.gl_PointCoord = pointSpriteTexcoords[" << corner
             << "];\n";
    }
    shader << "    outStream.Append(output);\n";
  }
  shader << "    \n"
            "    outStream.RestartStrip();\n"
            "}\n";
  return shader.str();
}

std::string CompilerInput(const std::string& hlsl) {
  return "// COMPILER INPUT HLSL BEGIN\n\n" + hlsl +
         "\n// COMPILER INPUT HLSL END\n";
}

}  // namespace

Direct3D11LinkText LinkForDirect3D11(
    const Direct3D11LinkLimits& limits,
    const Direct3D11Shader& vertex,
    const Direct3D11Shader& fragment,
    const std::vector<std::string>& transform_feedback_varyings,
    bool webgl2) {
  const Metadata metadata = {.vertex = ShaderFlags(&vertex),
                             .fragment = ShaderFlags(&fragment),
                             .shader_version = vertex.version};
  VaryingPacking packing;
  if (!packing.CollectAndPack(limits.max_varying_vectors,
                              MergedVaryings(vertex, fragment),
                              transform_feedback_varyings)) {
    return {};
  }
  const BuiltinInfo vertex_builtins =
      Builtins(Stage::kVertex, metadata, packing);
  const BuiltinInfo pixel_builtins =
      Builtins(Stage::kFragment, metadata, packing);
  const LinkHlsl link = ShaderLinkHlsl(vertex, fragment, metadata, packing,
                                       vertex_builtins, pixel_builtins);

  Direct3D11LinkText text;
  text.vertex =
      CompilerInput(VertexShaderForInputLayout(link.vertex, vertex.attributes));
  text.fragment = CompilerInput(PixelShaderForOutputSignature(
      link.pixel, PixelShaderOutputKey(limits, metadata, fragment, webgl2),
      metadata.fragment.frag_depth_usage, metadata.fragment.uses_sample_mask));
  if (metadata.vertex.uses_point_size) {
    text.vertex += CompilerInput(PointSpriteGeometryShader(
        limits, metadata, packing, vertex_builtins,
        Builtins(Stage::kGeometry, metadata, packing)));
  }
  return text;
}

}  // namespace xrio

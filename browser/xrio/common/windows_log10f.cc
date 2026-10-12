// SPDX-License-Identifier: BSD-3-Clause
// Copyright (C) 2008-2022 Advanced Micro Devices, Inc. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
// 1. Redistributions of source code must retain the above copyright notice,
//    this list of conditions and the following disclaimer.
// 2. Redistributions in binary form must reproduce the above copyright notice,
//    this list of conditions and the following disclaimer in the documentation
//    and/or other materials provided with the distribution.
// 3. Neither the name of the copyright holder nor the names of its
//    contributors may be used to endorse or promote products derived from this
//    software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.
#include "xrio/common/windows_log10f.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <limits>

namespace xrio {
namespace {

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

// log10(1 + j / 128) for j from 0 to 128, split into a leading part with its
// last bits clear and the rest.
constexpr std::array<uint32_t, 129> kLead = {
    0x00000000, 0x3b5d4000, 0x3bdc8000, 0x3c24c000, 0x3c5ac000, 0x3c884000,
    0x3ca2c000, 0x3cbd4000, 0x3cd78000, 0x3cf1c000, 0x3d05c000, 0x3d128000,
    0x3d1f4000, 0x3d2c0000, 0x3d388000, 0x3d450000, 0x3d518000, 0x3d5dc000,
    0x3d6a0000, 0x3d760000, 0x3d810000, 0x3d870000, 0x3d8d0000, 0x3d92c000,
    0x3d98c000, 0x3d9e8000, 0x3da44000, 0x3daa0000, 0x3dafc000, 0x3db58000,
    0x3dbb4000, 0x3dc0c000, 0x3dc64000, 0x3dcc0000, 0x3dd18000, 0x3dd6c000,
    0x3ddc4000, 0x3de1c000, 0x3de70000, 0x3dec8000, 0x3df1c000, 0x3df70000,
    0x3dfc4000, 0x3e00c000, 0x3e034000, 0x3e05c000, 0x3e088000, 0x3e0b0000,
    0x3e0d8000, 0x3e100000, 0x3e128000, 0x3e150000, 0x3e178000, 0x3e1a0000,
    0x3e1c8000, 0x3e1ec000, 0x3e214000, 0x3e23c000, 0x3e260000, 0x3e288000,
    0x3e2ac000, 0x3e2d4000, 0x3e2f8000, 0x3e31c000, 0x3e344000, 0x3e368000,
    0x3e38c000, 0x3e3b0000, 0x3e3d4000, 0x3e3fc000, 0x3e420000, 0x3e440000,
    0x3e464000, 0x3e488000, 0x3e4ac000, 0x3e4d0000, 0x3e4f4000, 0x3e514000,
    0x3e538000, 0x3e55c000, 0x3e57c000, 0x3e5a0000, 0x3e5c0000, 0x3e5e4000,
    0x3e604000, 0x3e624000, 0x3e648000, 0x3e668000, 0x3e688000, 0x3e6ac000,
    0x3e6cc000, 0x3e6ec000, 0x3e70c000, 0x3e72c000, 0x3e74c000, 0x3e76c000,
    0x3e78c000, 0x3e7ac000, 0x3e7cc000, 0x3e7ec000, 0x3e804000, 0x3e814000,
    0x3e824000, 0x3e834000, 0x3e840000, 0x3e850000, 0x3e860000, 0x3e870000,
    0x3e880000, 0x3e88c000, 0x3e89c000, 0x3e8ac000, 0x3e8bc000, 0x3e8c8000,
    0x3e8d8000, 0x3e8e8000, 0x3e8f4000, 0x3e904000, 0x3e914000, 0x3e920000,
    0x3e930000, 0x3e93c000, 0x3e94c000, 0x3e958000, 0x3e968000, 0x3e978000,
    0x3e984000, 0x3e994000, 0x3e9a0000,
};
constexpr std::array<uint32_t, 129> kTail = {
    0x00000000, 0x367a8e44, 0x368ed49f, 0x36c21451, 0x375211d6, 0x3720ea11,
    0x37e9eb59, 0x37b87be7, 0x37bf2560, 0x33d597a0, 0x37806a05, 0x3820581f,
    0x38223334, 0x378e3bac, 0x3810684f, 0x37feb7ae, 0x36a9d609, 0x37a68163,
    0x376a8b27, 0x384c8fd6, 0x3885183e, 0x3874a760, 0x380d1154, 0x38ea42bd,
    0x384c1571, 0x38ba66b8, 0x38e7da3b, 0x38eee632, 0x38d00911, 0x388bbede,
    0x378a0512, 0x3894c7a0, 0x38e30710, 0x36db2829, 0x3729d609, 0x38fa0e82,
    0x38bc9a75, 0x383a9297, 0x38dc83c8, 0x37eac335, 0x38706ac3, 0x389574c2,
    0x3892d068, 0x38615032, 0x3917acf4, 0x3967a126, 0x38217840, 0x38b420ab,
    0x38f9c7b2, 0x391103bd, 0x39169a6b, 0x390dd194, 0x38eda471, 0x38a38950,
    0x37f6844a, 0x395e1cdb, 0x390fcffc, 0x38503e9d, 0x394b00fd, 0x38a9910a,
    0x39518a31, 0x3882d2c2, 0x392488e4, 0x397b0aff, 0x388a22d8, 0x3902bd5e,
    0x39342f85, 0x39598811, 0x3972e6b1, 0x34d53654, 0x360ca25e, 0x39785cc0,
    0x39630710, 0x39424ed7, 0x39165101, 0x38be5421, 0x37e7b0c0, 0x394fd0c3,
    0x38efaaaa, 0x37a8f566, 0x3927c744, 0x383fa4d5, 0x392d9e39, 0x3803feae,
    0x390a268c, 0x39692b80, 0x38789b4f, 0x3909307d, 0x394a601c, 0x35e67edc,
    0x383e386d, 0x38a7743d, 0x38dccec3, 0x38ff57e0, 0x39079d8b, 0x390651a6,
    0x38f7bad9, 0x38d0ab82, 0x38979e7d, 0x381978ee, 0x397816c8, 0x39410cb2,
    0x39015384, 0x3863fa28, 0x39f41065, 0x39c7668a, 0x39968afa, 0x39430db9,
    0x38a18cf3, 0x39eb2907, 0x39a9e10c, 0x39492800, 0x385a53d1, 0x39ce0cf7,
    0x3979c7b2, 0x389f5d99, 0x39ceefcb, 0x39646a39, 0x380d7a9b, 0x39ad6650,
    0x390ac3b8, 0x39d9a9a8, 0x39548a99, 0x39f73c4b, 0x3980960e, 0x374b3d5a,
    0x39888f1e, 0x37679a07, 0x39826a13,
};

// 1 / F, for the F = 1/2 + j / 256 that the leading parts belong to.
constexpr std::array<uint32_t, 129> kInverse = {
    0x40000000, 0x3ffe03f8, 0x3ffc0fc1, 0x3ffa232d, 0x3ff83e10, 0x3ff6603e,
    0x3ff4898d, 0x3ff2b9d6, 0x3ff0f0f1, 0x3fef2eb7, 0x3fed7304, 0x3febbdb3,
    0x3fea0ea1, 0x3fe865ac, 0x3fe6c2b4, 0x3fe52598, 0x3fe38e39, 0x3fe1fc78,
    0x3fe07038, 0x3fdee95c, 0x3fdd67c9, 0x3fdbeb62, 0x3fda740e, 0x3fd901b2,
    0x3fd79436, 0x3fd62b81, 0x3fd4c77b, 0x3fd3680d, 0x3fd20d21, 0x3fd0b6a0,
    0x3fcf6475, 0x3fce168a, 0x3fcccccd, 0x3fcb8728, 0x3fca4588, 0x3fc907da,
    0x3fc7ce0c, 0x3fc6980c, 0x3fc565c8, 0x3fc43730, 0x3fc30c31, 0x3fc1e4bc,
    0x3fc0c0c1, 0x3fbfa030, 0x3fbe82fa, 0x3fbd6910, 0x3fbc5264, 0x3fbb3ee7,
    0x3fba2e8c, 0x3fb92144, 0x3fb81703, 0x3fb70fbb, 0x3fb60b61, 0x3fb509e7,
    0x3fb40b41, 0x3fb30f63, 0x3fb21643, 0x3fb11fd4, 0x3fb02c0b, 0x3faf3ade,
    0x3fae4c41, 0x3fad602b, 0x3fac7692, 0x3fab8f6a, 0x3faaaaab, 0x3fa9c84a,
    0x3fa8e83f, 0x3fa80a81, 0x3fa72f05, 0x3fa655c4, 0x3fa57eb5, 0x3fa4a9cf,
    0x3fa3d70a, 0x3fa3065e, 0x3fa237c3, 0x3fa16b31, 0x3fa0a0a1, 0x3f9fd80a,
    0x3f9f1166, 0x3f9e4cad, 0x3f9d89d9, 0x3f9cc8e1, 0x3f9c09c1, 0x3f9b4c70,
    0x3f9a90e8, 0x3f99d723, 0x3f991f1a, 0x3f9868c8, 0x3f97b426, 0x3f97012e,
    0x3f964fda, 0x3f95a025, 0x3f94f209, 0x3f944581, 0x3f939a86, 0x3f92f114,
    0x3f924925, 0x3f91a2b4, 0x3f90fdbc, 0x3f905a38, 0x3f8fb824, 0x3f8f177a,
    0x3f8e7835, 0x3f8dda52, 0x3f8d3dcb, 0x3f8ca29c, 0x3f8c08c1, 0x3f8b7034,
    0x3f8ad8f3, 0x3f8a42f8, 0x3f89ae41, 0x3f891ac7, 0x3f888889, 0x3f87f781,
    0x3f8767ab, 0x3f86d905, 0x3f864b8a, 0x3f85bf37, 0x3f853408, 0x3f84a9fa,
    0x3f842108, 0x3f839930, 0x3f83126f, 0x3f828cc0, 0x3f820821, 0x3f81848e,
    0x3f810204, 0x3f808081, 0x3f800000,
};

constexpr uint32_t kExponentMask = 0x7f800000;
constexpr uint32_t kMantissaMask = 0x007fffff;
constexpr uint32_t kQuietBit = 0x00400000;
constexpr uint32_t kHalf = 0x3f000000;
constexpr uint32_t kOne = 0x3f800000;

// Each statement is one instruction of the original, so that no compiler
// fuses or reorders an operation the original rounds on its own.
float NearOne(float x) {
  const float r = x - 1.0f;
  const float two_plus_r = 2.0f + r;
  float u = r / two_plus_r;
  const float correction = r * u;
  u = u + u;
  const float v = u * u;
  const float u3 = u * v;
  const float series = std::fma(Float(0x3c4ccccd), v, Float(0x3daaaaab));
  float r2 = std::fma(u3, series, -correction);
  const float r_lead = Float(std::bit_cast<uint32_t>(r) & 0xffff0000);
  const float r_trail = r - r_lead;
  r2 = r2 + r_trail;
  const float lead_log10e = Float(0x3ede0000);
  const float tail_log10e = Float(0x3a37b152);
  const float high = r2 * lead_log10e;
  float low = r_lead * tail_log10e;
  const float lead = r_lead * lead_log10e;
  low = std::fma(r2, tail_log10e, low);
  float result = low + high;
  result = result + lead;
  return result;
}

}  // namespace

float WindowsLog10f(float x) {
  uint32_t bits = std::bit_cast<uint32_t>(x);
  if ((bits & kExponentMask) == kExponentMask) {
    if (bits == 0x7f800000) {
      return x;
    }
    if (bits == 0xff800000) {
      return Float(0x7fc00000);
    }
    // A NaN comes back quiet, with its sign and payload.
    return Float(bits | kQuietBit);
  }
  if (x == 0.0f) {
    return -std::numeric_limits<float>::infinity();
  }
  if (x < 0.0f) {
    return Float(0x7fc00000);
  }

  float exponent = static_cast<float>(static_cast<int32_t>(bits >> 23) - 127);
  uint32_t mantissa = bits & kMantissaMask;
  if (exponent == -127.0f) {
    // A subnormal is normalized by subtracting 1 from 1.mantissa.
    const float normalized = Float(mantissa | kOne) - 1.0f;
    const uint32_t normalized_bits = std::bit_cast<uint32_t>(normalized);
    exponent =
        static_cast<float>(static_cast<int32_t>(normalized_bits >> 23) - 253);
    mantissa = normalized_bits & kMantissaMask;
    bits = mantissa;
  }

  if (std::fabs(x - 1.0f) < Float(0x3d800000)) {
    return NearOne(x);
  }

  // F is the mantissa rounded to 7 bits, and Y the mantissa, both in [1/2, 1].
  const uint32_t rounded = (bits & 0x007f0000) + ((bits & 0x00008000) << 1);
  const uint32_t index = rounded >> 16;
  const float y = Float(mantissa | kHalf);
  const float f = Float(rounded | kHalf);
  float r = f - y;
  r = r * Float(kInverse[index]);
  const float series = std::fma(Float(0x3eaaaaab), r, Float(kHalf));
  const float r_squared = r * r;
  r = std::fma(r_squared, series, r);
  r = r * Float(0x3ede5bd9);
  float low = std::fma(exponent, Float(0x39826a13), -r);
  float result = std::fma(exponent, Float(0x3e9a0000), Float(kLead[index]));
  low = low + Float(kTail[index]);
  result = result + low;
  return result;
}

}  // namespace xrio

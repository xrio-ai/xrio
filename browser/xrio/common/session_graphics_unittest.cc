// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/session_graphics.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <string>
#include <utility>

#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// The values the Persona schema admits for its finite fields, as
// packages/contract/src/Persona.ts states them.
constexpr std::array<const char*, 3> kOperatingSystemNames = {"windows",
                                                              "macos", "linux"};
constexpr std::array<uint32_t, 4> kVendorIds = {0x10de, 0x1002, 0x8086,
                                                0x4d4f4351};
constexpr std::array<int, 4> kMaxSamples = {4, 8, 16, 32};
constexpr std::array<int, 7> kSubgroupSizes = {0, 4, 8, 16, 32, 64, 128};
constexpr std::array<const char*, 2> kDisplayServerNames = {"wayland", "x11"};
constexpr std::array<const char*, 7> kOptionalFeatures = {
    "timestamp-query",
    "shader-f16",
    "subgroups",
    "subgroup-size-control",
    "bgra8unorm-storage",
    "texture-formats-tier2",
    "texture-compression-unaligned"};

SessionGraphics Nvidia() {
  return {.operating_system = SessionGraphics::OperatingSystem::kWindows,
          .vendor = SessionGraphics::Vendor::kNvidia,
          .device_id = 0x2860,
          .description = "NVIDIA GeForce RTX 4070 Laptop GPU",
          .max_samples = 16,
          .webgpu = SessionGraphics::WebGpu{
              .subgroup_min_size = 32,
              .subgroup_max_size = 32,
              .optional_features = {"timestamp-query", "shader-f16"}}};
}

TEST(SessionGraphicsTest, DecodesWhatItEncodes) {
  EXPECT_EQ(DecodeSessionGraphics(EncodeSessionGraphics(Nvidia())), Nvidia());

  SessionGraphics qualcomm = Nvidia();
  qualcomm.vendor = SessionGraphics::Vendor::kQualcomm;
  qualcomm.device_id = 0xffffffff;
  qualcomm.webgpu.reset();
  qualcomm.operating_system = SessionGraphics::OperatingSystem::kMacos;
  EXPECT_EQ(DecodeSessionGraphics(EncodeSessionGraphics(qualcomm)), qualcomm);

  SessionGraphics on_linux = Nvidia();
  on_linux.operating_system = SessionGraphics::OperatingSystem::kLinux;
  on_linux.webgpu.reset();
  for (const auto display_server : {SessionGraphics::DisplayServer::kWayland,
                                    SessionGraphics::DisplayServer::kX11}) {
    on_linux.display_server = display_server;
    EXPECT_EQ(DecodeSessionGraphics(EncodeSessionGraphics(on_linux)), on_linux);
  }
}

// A Linux Persona names its display server, which ANGLE's backend follows,
// and no other Persona names one.
TEST(SessionGraphicsTest, RefusesADisplayServerOnlyALinuxPersonaHolds) {
  SessionGraphics on_linux = Nvidia();
  on_linux.operating_system = SessionGraphics::OperatingSystem::kLinux;
  on_linux.display_server = SessionGraphics::DisplayServer::kX11;
  const std::string valid = EncodeSessionGraphics(on_linux);
  const auto replaced = [&](std::string_view from, std::string_view to) {
    std::string changed = valid;
    base::ReplaceFirstSubstringAfterOffset(&changed, 0, from, to);
    EXPECT_NE(changed, valid) << from;
    return DecodeSessionGraphics(changed);
  };
  EXPECT_TRUE(DecodeSessionGraphics(valid));
  EXPECT_FALSE(replaced("\"x11\"", "null"));
  EXPECT_FALSE(replaced("\"x11\"", "\"mir\""));
  EXPECT_FALSE(replaced("\"x11\"", "1"));
  EXPECT_FALSE(replaced("\"linux\"", "\"windows\""));
  EXPECT_FALSE(replaced("\"displayServer\"", "\"display\""));
  EXPECT_EQ(SessionGraphics::DisplayServerNamed("wayland"),
            SessionGraphics::DisplayServer::kWayland);
  EXPECT_FALSE(SessionGraphics::DisplayServerNamed("Wayland"));
}

TEST(SessionGraphicsTest, PresentsLinuxWebGlForItsGenerationsAndArchitectures) {
  using DisplayServer = SessionGraphics::DisplayServer;
  using Vendor = SessionGraphics::Vendor;
  const auto presents = [](Vendor vendor, uint32_t device_id) {
    return SessionGraphics::PresentsOnLinux(vendor, device_id,
                                            DisplayServer::kWayland) &&
           SessionGraphics::PresentsOnLinux(vendor, device_id,
                                            DisplayServer::kX11);
  };
  // Intel's Gen9 big cores, Kaby Lake and Coffee Lake, and Gen11's Ice
  // Lake, the measured one.
  EXPECT_TRUE(presents(Vendor::kIntel, 0x5917));
  EXPECT_TRUE(presents(Vendor::kIntel, 0x3e92));
  EXPECT_TRUE(presents(Vendor::kIntel, 0x8a56));
  EXPECT_FALSE(SessionGraphics::IntelHasAstcHdr(0x5917));
  EXPECT_TRUE(SessionGraphics::IntelHasAstcHdr(0x8a56));
  // Not Broadwell (Gen8, without ASTC), Gemini Lake (Gen9's low power, with
  // ASTC HDR), Ivy Bridge (Gen7, crocus), Tiger Lake (Gen12, with a WebGPU
  // adapter) or a device Dawn does not know.
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x1616,
                                                DisplayServer::kWayland));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x3185,
                                                DisplayServer::kWayland));
  // Apollo Lake, a Broxton whose ids Dawn's Gen9 holds beside Cannon Lake's.
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x5a84,
                                                DisplayServer::kWayland));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x5a84,
                                                DisplayServer::kX11));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x0166,
                                                DisplayServer::kX11));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0x9a49,
                                                DisplayServer::kWayland));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kIntel, 0xffff,
                                                DisplayServer::kWayland));
  // NVIDIA's Turing to Blackwell under X11 alone: a GTX 1650, an RTX 3060,
  // the measured RTX 4060 Ti and an RTX 5090, not a Pascal GTX 1060; and
  // never AMD's or Qualcomm's.
  for (const uint32_t device_id : {0x1f82, 0x2503, 0x2803, 0x2b85}) {
    EXPECT_TRUE(SessionGraphics::PresentsOnLinux(Vendor::kNvidia, device_id,
                                                 DisplayServer::kX11))
        << device_id;
    EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kNvidia, device_id,
                                                  DisplayServer::kWayland))
        << device_id;
  }
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kNvidia, 0x1c03,
                                                DisplayServer::kX11));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kAmd, 0x1638,
                                                DisplayServer::kX11));
  EXPECT_FALSE(SessionGraphics::PresentsOnLinux(Vendor::kQualcomm, 0x0636,
                                                DisplayServer::kWayland));
}

// The GPU service refuses anything a Persona could not hold.
TEST(SessionGraphicsTest, RefusesValuesNoPersonaHolds) {
  const std::string valid = EncodeSessionGraphics(Nvidia());
  const auto replaced = [&](std::string_view from, std::string_view to) {
    std::string changed = valid;
    base::ReplaceFirstSubstringAfterOffset(&changed, 0, from, to);
    EXPECT_NE(changed, valid) << from;
    return DecodeSessionGraphics(changed);
  };
  EXPECT_FALSE(DecodeSessionGraphics(""));
  EXPECT_FALSE(DecodeSessionGraphics("{}"));
  EXPECT_FALSE(replaced("\"windows\"", "\"android\""));
  EXPECT_FALSE(replaced("4318.0", "4319.0"));
  EXPECT_FALSE(replaced("10336.0", "0.0"));
  EXPECT_FALSE(replaced("10336.0", "10336.5"));
  EXPECT_FALSE(replaced("RTX 4070", "RTX, 4070"));
  EXPECT_FALSE(replaced("NVIDIA GeForce", " NVIDIA GeForce"));
  EXPECT_FALSE(replaced("\"maxSamples\":16", "\"maxSamples\":12"));
  EXPECT_FALSE(replaced("\"subgroupMinSize\":32", "\"subgroupMinSize\":64"));
  EXPECT_FALSE(replaced("shader-f16", "timestamp-query"));
  EXPECT_FALSE(replaced("shader-f16", "texture-compression-bc"));
  EXPECT_FALSE(replaced("\"vendorId\"", "\"vendor\""));
  // A display server no Persona names, on any operating system.
  EXPECT_FALSE(replaced("\"displayServer\":null", "\"displayServer\":\"mir\""));
}

TEST(SessionGraphicsTest, NamesEachVendorAndOperatingSystemItKnows) {
  for (const auto vendor :
       {SessionGraphics::Vendor::kNvidia, SessionGraphics::Vendor::kAmd,
        SessionGraphics::Vendor::kIntel, SessionGraphics::Vendor::kQualcomm}) {
    EXPECT_EQ(SessionGraphics::VendorOf(SessionGraphics::VendorId(vendor)),
              vendor);
  }
  EXPECT_FALSE(SessionGraphics::VendorOf(0x1414));
  EXPECT_EQ(SessionGraphics::OperatingSystemNamed("macos"),
            SessionGraphics::OperatingSystem::kMacos);
  EXPECT_FALSE(SessionGraphics::OperatingSystemNamed("android"));
}

// Every value of the Persona schema's finite graphics fields decodes, with
// the other fields at their edges: the GPU service treats a string from the
// browser that does not decode as a broken build.
TEST(SessionGraphicsTest, DecodesEveryValueOfTheSchemasFiniteFields) {
  const auto decodes = [](const SessionGraphics& graphics) {
    return DecodeSessionGraphics(EncodeSessionGraphics(graphics)) == graphics;
  };
  for (const char* name : kOperatingSystemNames) {
    for (const uint32_t vendor_id : kVendorIds) {
      for (const int max_samples : kMaxSamples) {
        SessionGraphics graphics = Nvidia();
        graphics.operating_system =
            *SessionGraphics::OperatingSystemNamed(name);
        graphics.vendor = *SessionGraphics::VendorOf(vendor_id);
        graphics.max_samples = max_samples;
        if (graphics.IsLinux()) {
          for (const char* display_server : kDisplayServerNames) {
            graphics.display_server =
                *SessionGraphics::DisplayServerNamed(display_server);
            EXPECT_TRUE(decodes(graphics))
                << name << " " << display_server << " " << vendor_id;
          }
          continue;
        }
        EXPECT_TRUE(decodes(graphics)) << name << " " << vendor_id;
      }
    }
  }
  for (const int min_size : kSubgroupSizes) {
    for (const int max_size : kSubgroupSizes) {
      if (min_size > max_size) {
        continue;
      }
      SessionGraphics graphics = Nvidia();
      graphics.webgpu->subgroup_min_size = min_size;
      graphics.webgpu->subgroup_max_size = max_size;
      EXPECT_TRUE(decodes(graphics)) << min_size << " " << max_size;
    }
  }
  SessionGraphics graphics = Nvidia();
  graphics.webgpu->optional_features.assign(kOptionalFeatures.begin(),
                                            kOptionalFeatures.end());
  EXPECT_TRUE(decodes(graphics));
  graphics.description = std::string(127, '~');
  graphics.device_id = 0xffffffff;
  EXPECT_TRUE(decodes(graphics));
}

// A deterministic generator (SplitMix64), so that a failure is the same on
// every run.
class Generator {
 public:
  explicit Generator(uint64_t seed) : state_(seed) {}

  uint64_t Next() {
    uint64_t z = (state_ += 0x9e3779b97f4a7c15u);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9u;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebu;
    return z ^ (z >> 31);
  }

  // Uniform enough in [0, bound) for these tests.
  uint64_t Below(uint64_t bound) { return Next() % bound; }

 private:
  uint64_t state_;
};

// A description the Persona admits: 1 to 127 bytes of printable ASCII
// without commas or edge spaces, often with the characters JSON escapes.
std::string Description(Generator& random) {
  std::string description;
  const size_t length = 1 + random.Below(127);
  while (description.size() < length) {
    char c = random.Below(4) == 0 ? (random.Below(2) ? '"' : '\\')
                                  : static_cast<char>(' ' + random.Below(95));
    if (c == ',' || (c == ' ' && (description.empty() ||
                                  description.size() + 1 == length))) {
      continue;
    }
    description.push_back(c);
  }
  return description;
}

// Any value the Persona's schema admits, edges included.
SessionGraphics Admitted(Generator& random) {
  SessionGraphics graphics;
  graphics.operating_system = *SessionGraphics::OperatingSystemNamed(
      kOperatingSystemNames[random.Below(kOperatingSystemNames.size())]);
  graphics.vendor =
      *SessionGraphics::VendorOf(kVendorIds[random.Below(kVendorIds.size())]);
  switch (random.Below(4)) {
    case 0:
      graphics.device_id = 1;
      break;
    case 1:
      graphics.device_id = 0xffffffff;
      break;
    default:
      graphics.device_id = static_cast<uint32_t>(1 + random.Below(0xffffffff));
  }
  graphics.description = Description(random);
  graphics.max_samples = kMaxSamples[random.Below(kMaxSamples.size())];
  if (graphics.IsLinux()) {
    graphics.display_server = *SessionGraphics::DisplayServerNamed(
        kDisplayServerNames[random.Below(kDisplayServerNames.size())]);
  }
  if (random.Below(4) == 0) {
    return graphics;
  }
  SessionGraphics::WebGpu webgpu;
  int min_size = kSubgroupSizes[random.Below(kSubgroupSizes.size())];
  int max_size = kSubgroupSizes[random.Below(kSubgroupSizes.size())];
  if (min_size > max_size) {
    std::swap(min_size, max_size);
  }
  webgpu.subgroup_min_size = min_size;
  webgpu.subgroup_max_size = max_size;
  // A subset, in any order.
  auto features = kOptionalFeatures;
  for (size_t i = features.size() - 1; i > 0; --i) {
    std::swap(features[i], features[random.Below(i + 1)]);
  }
  for (size_t i = 0, count = random.Below(features.size() + 1); i < count;
       ++i) {
    webgpu.optional_features.push_back(features[i]);
  }
  graphics.webgpu = std::move(webgpu);
  return graphics;
}

TEST(SessionGraphicsTest, DecodesEveryGeneratedValueThePersonaAdmits) {
  Generator random(0x6772617068696373);
  for (int i = 0; i < 2000; ++i) {
    const SessionGraphics graphics = Admitted(random);
    const std::string encoded = EncodeSessionGraphics(graphics);
    EXPECT_EQ(DecodeSessionGraphics(encoded), graphics) << encoded;
  }
}

// Moves an admitted value's encoding just outside one of the Persona's
// bounds.
void PushOutOfBounds(base::DictValue& object, Generator& random) {
  base::DictValue* webgpu = object.FindDict("webgpu");
  if (!webgpu && random.Below(3) == 0) {
    webgpu = object
                 .Set("webgpu", base::DictValue()
                                    .Set("subgroupMinSize", 0)
                                    .Set("subgroupMaxSize", 0)
                                    .Set("optionalFeatures", base::ListValue()))
                 ->GetIfDict();
  }
  const std::string description = *object.FindString("description");
  const double device_id = *object.FindDouble("deviceId");
  const uint64_t way = webgpu ? random.Below(20) : random.Below(15);
  switch (way) {
    case 0: {
      const size_t at = random.Below(description.size() + 1);
      object.Set("description",
                 description.substr(0, at) + "," + description.substr(at));
      break;
    }
    case 1:
      object.Set("description", " " + description);
      break;
    case 2:
      object.Set("description", description + " ");
      break;
    case 3:
      object.Set("description", std::string(128, 'x'));
      break;
    case 4: {
      constexpr std::array<const char*, 3> kOutsideAscii = {"\x01", "\x7f",
                                                            "\xc3\xa9"};
      object.Set("description",
                 description + kOutsideAscii[random.Below(3)] + "x");
      break;
    }
    case 5:
      object.Set("description", "");
      break;
    case 6:
      object.Set("deviceId", 0.0);
      break;
    case 7:
      object.Set("deviceId", device_id + 0.5);
      break;
    case 8:
      object.Set("deviceId", 4294967296.0 + random.Below(1000));
      break;
    case 9:
      object.Set("deviceId", -device_id);
      break;
    case 10: {
      uint32_t vendor_id = 0;
      do {
        vendor_id = static_cast<uint32_t>(random.Next());
      } while (std::ranges::contains(kVendorIds, vendor_id));
      object.Set("vendorId", static_cast<double>(vendor_id));
      break;
    }
    case 11:
      object.Set("operatingSystem", "android");
      break;
    case 12: {
      int samples = 0;
      do {
        samples = static_cast<int>(random.Below(65));
      } while (std::ranges::contains(kMaxSamples, samples));
      object.Set("maxSamples", samples);
      break;
    }
    case 13:
      object.Set("extra", 1);
      break;
    case 14: {
      constexpr std::array<const char*, 7> kKeys = {
          "operatingSystem", "vendorId", "deviceId",     "description",
          "maxSamples",      "webgpu",   "displayServer"};
      const std::string_view key = kKeys[random.Below(kKeys.size())];
      // A display server is out of bounds missing, or named as no Persona
      // names one.
      constexpr std::array<const char*, 4> kUnnamed = {"mir", "Wayland",
                                                       "x11 ", ""};
      if (key == "displayServer" && random.Below(2)) {
        object.Set(key, kUnnamed[random.Below(kUnnamed.size())]);
      } else {
        object.Remove(key);
      }
      break;
    }
    case 15: {
      base::ListValue* features = webgpu->FindList("optionalFeatures");
      if (features->empty()) {
        features->Append(
            kOptionalFeatures[random.Below(kOptionalFeatures.size())]);
      }
      features->Append((*features)[random.Below(features->size())].Clone());
      break;
    }
    case 16:
      webgpu->FindList("optionalFeatures")->Append("texture-compression-bc");
      break;
    case 17:
      webgpu->Set("subgroupMinSize", 128);
      webgpu->Set("subgroupMaxSize",
                  kSubgroupSizes[random.Below(kSubgroupSizes.size() - 1)]);
      break;
    case 18:
      webgpu->Set(random.Below(2) ? "subgroupMinSize" : "subgroupMaxSize",
                  3 + 2 * static_cast<int>(random.Below(8)));
      break;
    default:
      object.Set("webgpu", static_cast<int>(random.Below(2)));
  }
}

TEST(SessionGraphicsTest, RefusesEveryGeneratedValueOutsideTheBounds) {
  Generator random(0x626f756e6473);
  for (int i = 0; i < 2000; ++i) {
    auto object = base::JSONReader::ReadDict(
        EncodeSessionGraphics(Admitted(random)), base::JSON_PARSE_RFC);
    ASSERT_TRUE(object);
    PushOutOfBounds(*object, random);
    const auto encoded = base::WriteJson(*object);
    ASSERT_TRUE(encoded);
    EXPECT_FALSE(DecodeSessionGraphics(*encoded)) << *encoded;
  }
}

}  // namespace
}  // namespace xrio

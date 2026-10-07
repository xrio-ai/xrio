// SPDX-License-Identifier: AGPL-3.0-only
#include "gpu/command_buffer/service/decoder_client.h"

namespace gpu {

// Chromium requires nonempty virtual defaults out of line. Compile this ABI
// default in the service target to avoid a cycle with our shader-cache helper.
bool DecoderClient::HasGlShaderDiskCache() const {
  return false;
}

}  // namespace gpu

// SPDX-License-Identifier: AGPL-3.0-only
#include "gpu/command_buffer/service/decoder_client.h"

#include "base/strings/string_util.h"
#include "base/unguessable_token.h"

namespace gpu {

// Chromium requires nonempty virtual defaults out of line. Compile these ABI
// defaults in the service target to avoid a cycle with our helpers.
bool DecoderClient::HasGlShaderDiskCache() const {
  return false;
}

base::UnguessableToken DecoderClient::BrowserContextToken() const {
  return base::UnguessableToken();
}

const std::string& DecoderClient::SessionGraphics() const {
  return base::EmptyString();
}

}  // namespace gpu

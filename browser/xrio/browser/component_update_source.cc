// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/component_update_source.h"

#include "base/command_line.h"
#include "components/component_updater/component_updater_command_line_config_policy.h"
#include "url/gurl.h"

namespace xrio {

bool HasComponentUpdateSource(const base::CommandLine& command_line) {
  // Read by the updater's own parser, so that a source counts here exactly
  // when the updater would send to it.
  return component_updater::ComponentUpdaterCommandLineConfigPolicy(
             &command_line)
      .UrlSourceOverride()
      .is_valid();
}

}  // namespace xrio

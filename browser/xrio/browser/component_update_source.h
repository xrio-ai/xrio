// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_COMPONENT_UPDATE_SOURCE_H_
#define XRIO_BROWSER_COMPONENT_UPDATE_SOURCE_H_

namespace base {
class CommandLine;
}  // namespace base

namespace xrio {

// Whether the user gave the component updater a server of their own, with
// `--component-updater=url-source=<url>`. Without one, the component updater
// has no server: no check, download or ping leaves the browser, whether it
// was scheduled or a page asked for it.
bool HasComponentUpdateSource(const base::CommandLine& command_line);

}  // namespace xrio

#endif  // XRIO_BROWSER_COMPONENT_UPDATE_SOURCE_H_

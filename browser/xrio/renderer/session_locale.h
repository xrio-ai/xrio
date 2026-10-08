// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_SESSION_LOCALE_H_
#define XRIO_RENDERER_SESSION_LOCALE_H_

namespace xrio {

// Applies the assigned locale after fork, before Blink and V8 cache defaults.
void InitializeSessionLocale();

}  // namespace xrio

#endif  // XRIO_RENDERER_SESSION_LOCALE_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_REFUSING_URL_LOADER_FACTORY_H_
#define XRIO_BROWSER_REFUSING_URL_LOADER_FACTORY_H_

#include "base/memory/scoped_refptr.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"

namespace xrio {

// Returns a loader factory that sends nothing: no network service serves it,
// so every request made through it, or through a clone of it, fails at once
// as a request whose peer has gone does, which SimpleURLLoader reports as
// net::ERR_FAILED. Safe Browsing's senders take it in place of a real
// factory: each would send what it checks or reports to Google's servers,
// outside a Session's proxy, and each already handles a request that fails,
// as when those servers cannot be reached. The factory belongs to the
// sequence that creates it, as any SharedURLLoaderFactory does, and its
// clones to theirs.
scoped_refptr<network::SharedURLLoaderFactory> CreateRefusingURLLoaderFactory();

}  // namespace xrio

#endif  // XRIO_BROWSER_REFUSING_URL_LOADER_FACTORY_H_

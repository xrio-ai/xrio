// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_NET_ANSWERED_REDIRECT_H_
#define XRIO_NET_ANSWERED_REDIRECT_H_

#include <cstddef>
#include <optional>

#include "base/supports_user_data.h"
#include "url/gurl.h"

namespace xrio {

// Gives `request`, a net::URLRequest, the redirect its chain's first request,
// for `from`, is answered with: a 302 to `to`, made by net's job factory
// (AnsweredRedirectTo) in place of a request to the network. The network
// service gives it, from a navigation request's trusted parameters alone,
// before the request starts (xrio::GiveAnsweredRedirect in //xrio/network).
void SetAnsweredRedirect(base::SupportsUserData& request,
                         const GURL& from,
                         const GURL& to);

// Where `request` is redirected to, if it has a redirect to answer and it is
// its chain's first request (`chain_length` 1) for the redirect's `from`
// (`url`): it is answered before anything of it is sent. A request a redirect
// led there, or for another URL, has none, and goes to the network.
std::optional<GURL> AnsweredRedirectTo(const base::SupportsUserData& request,
                                       const GURL& url,
                                       size_t chain_length);

}  // namespace xrio

#endif  // XRIO_NET_ANSWERED_REDIRECT_H_

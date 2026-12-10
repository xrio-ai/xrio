// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_ANSWERED_REDIRECT_H_
#define XRIO_BROWSER_ANSWERED_REDIRECT_H_

class GURL;

namespace network {
struct ResourceRequest;
}

namespace xrio {

// Asks the network service to answer the first request of a navigation sent
// through a page (Xrio.navigateThrough, AnsweredRedirectOf), its request for
// `from`, with a 302 to `to` before anything of it is sent: in `request`'s
// trusted parameters, which only the browser process sets
// (xrio::GiveAnsweredRedirect in //xrio/network). net follows that redirect as
// one from the network, so the request after it, and a restart from `from`,
// are made as after a redirect from the network. A request without trusted
// parameters is unchanged.
void GiveAnsweredRedirect(const GURL& from,
                          const GURL& to,
                          network::ResourceRequest& request);

// Takes the redirect GiveAnsweredRedirect asked for back out of `request`, as
// its navigation's loader follows a redirect: only the first request is
// answered, by the network loader it started with, whose own copy a
// Critical-CH restart's return reuses. A later request for that page that
// starts a network loader of its own, as after a service worker's redirect
// back to it, goes to the network.
void FollowedRedirect(network::ResourceRequest& request);

}  // namespace xrio

#endif  // XRIO_BROWSER_ANSWERED_REDIRECT_H_

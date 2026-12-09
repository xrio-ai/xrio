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

// Whether `request` is for the page its navigation is sent through. Its
// loader sends the chain's first such request, and a Critical-CH restart's
// return to that page, to the network service past every interceptor, such as
// a service worker for that page, and the network service answers it. A
// site's own redirect back to that page goes through the interceptors as any
// redirect does.
bool IsForThePageSentThrough(const network::ResourceRequest& request);

}  // namespace xrio

#endif  // XRIO_BROWSER_ANSWERED_REDIRECT_H_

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

// Whether `request` is for the page its navigation is sent through, as its
// first request is, or a restart's from it: no interceptor of the navigation's
// loader, such as a service worker for that page, may take it, and it goes to
// the network service, which answers it.
bool IsForThePageSentThrough(const network::ResourceRequest& request);

}  // namespace xrio

#endif  // XRIO_BROWSER_ANSWERED_REDIRECT_H_

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_NETWORK_ANSWERED_REDIRECT_H_
#define XRIO_NETWORK_ANSWERED_REDIRECT_H_

namespace net {
class URLRequest;
}

namespace network {
struct ResourceRequest;
}

namespace xrio {

// Gives `url_request` the redirect the browser asked its first request to be
// answered with, for a navigation sent through a page (Xrio.navigateThrough):
// from `request`'s trusted parameters, which only the browser process sets
// and the network service refuses from any other, and for a navigation
// request alone. net's job factory then answers that request with a 302,
// before anything of it is sent, and net follows the redirect as one from the
// network (xrio::AnsweredRedirectTo). Any other request is unchanged.
void GiveAnsweredRedirect(const network::ResourceRequest& request,
                          net::URLRequest& url_request);

}  // namespace xrio

#endif  // XRIO_NETWORK_ANSWERED_REDIRECT_H_

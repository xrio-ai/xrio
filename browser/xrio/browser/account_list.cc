// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/account_list.h"

#include <optional>
#include <utility>

#include "base/check.h"
#include "base/check_op.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "net/base/isolation_info.h"
#include "net/base/schemeful_site.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_partition_key.h"
#include "net/cookies/cookie_partition_key_collection.h"
#include "net/cookies/cookie_util.h"
#include "net/cookies/site_for_cookies.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "services/network/public/mojom/fetch_api.mojom-shared.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace xrio {

network::ResourceRequest AccountListRequest(const GURL& url) {
  // GaiaAuthFetcher::CreateAndStartGaiaFetcher gives every credentialed
  // request the account origin as its site for cookies and its isolation.
  const url::Origin origin = url::Origin::Create(url);
  network::ResourceRequest request;
  request.url = url;
  request.method = "POST";
  request.credentials_mode = network::mojom::CredentialsMode::kInclude;
  request.site_for_cookies = net::SiteForCookies::FromOrigin(origin);
  request.trusted_params = network::ResourceRequest::TrustedParams();
  request.trusted_params->isolation_info =
      net::IsolationInfo::CreateForInternalRequest(origin);
  return request;
}

void CarriesCookies(network::mojom::CookieManager& cookie_manager,
                    const network::ResourceRequest& request,
                    base::OnceCallback<void(bool)> callback) {
  CHECK_EQ(request.credentials_mode, network::mojom::CredentialsMode::kInclude);
  CHECK(request.trusted_params.has_value());
  const net::IsolationInfo& isolation = request.trusted_params->isolation_info;

  // As URLRequest::set_isolation_info and
  // URLRequestHttpJob::AddCookieHeaderAndStart derive them. Neither of the
  // switches passed as false can exclude a cookie; they only add SameSite ones.
  const bool main_frame_navigation =
      isolation.request_type() == net::IsolationInfo::RequestType::kMainFrame;
  net::CookieOptions options;
  options.set_include_httponly();
  options.set_same_site_cookie_context(
      net::cookie_util::ComputeSameSiteContextForRequest(
          request.method, {request.url}, request.site_for_cookies,
          request.request_initiator, main_frame_navigation,
          /*force_ignore_site_for_cookies=*/false,
          /*ignore_unsafe_method_for_same_site_lax=*/false));
  const std::optional<net::CookiePartitionKey> partition_key =
      net::CookiePartitionKey::FromNetworkIsolationKey(
          isolation.network_isolation_key(), isolation.site_for_cookies(),
          net::SchemefulSite(request.url), main_frame_navigation);

  cookie_manager.GetCookieList(
      request.url, options, net::CookiePartitionKeyCollection(partition_key),
      base::BindOnce(
          [](base::OnceCallback<void(bool)> callback,
             const net::CookieAccessResultList& included,
             const net::CookieAccessResultList& excluded) {
            std::move(callback).Run(!included.empty());
          },
          // A cookie manager that disconnects drops its answer, and until it
          // says otherwise the jar may hold a cookie.
          mojo::WrapCallbackWithDefaultInvokeIfNotRun(std::move(callback),
                                                      true)));
}

}  // namespace xrio

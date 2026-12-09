// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/net/answered_redirect.h"

#include <memory>
#include <utility>

namespace xrio {
namespace {

// The key of the redirect on the request.
constexpr char kAnsweredRedirectKey[] = "xrio::AnsweredRedirect";

// The redirect, as user data.
class AnsweredRedirectData final : public base::SupportsUserData::Data {
 public:
  AnsweredRedirectData(GURL from, GURL to)
      : from_(std::move(from)), to_(std::move(to)) {}

  const GURL& from() const { return from_; }
  const GURL& to() const { return to_; }

 private:
  const GURL from_;
  const GURL to_;
};

}  // namespace

void SetAnsweredRedirect(base::SupportsUserData& request,
                         const GURL& from,
                         const GURL& to) {
  request.SetUserData(kAnsweredRedirectKey,
                      std::make_unique<AnsweredRedirectData>(from, to));
}

std::optional<GURL> AnsweredRedirectTo(const base::SupportsUserData& request,
                                       const GURL& url,
                                       size_t chain_length) {
  const auto* redirect = static_cast<const AnsweredRedirectData*>(
      request.GetUserData(kAnsweredRedirectKey));
  if (!redirect || chain_length != 1 || url != redirect->from()) {
    return std::nullopt;
  }
  return redirect->to();
}

}  // namespace xrio

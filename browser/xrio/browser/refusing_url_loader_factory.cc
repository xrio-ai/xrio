// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/refusing_url_loader_factory.h"

#include <tuple>

#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/cpp/wrapper_shared_url_loader_factory.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"

namespace xrio {

scoped_refptr<network::SharedURLLoaderFactory>
CreateRefusingURLLoaderFactory() {
  // The receiving end is dropped at once, so nothing serves the factory: each
  // request's message is discarded with the pipes it carries, and its client
  // sees its pipe close. Chromium's NotImplementedURLLoaderFactory is not
  // used, since it treats every request it gets as a bug and stops a DCHECK
  // build on it.
  mojo::PendingRemote<network::mojom::URLLoaderFactory> factory;
  std::ignore = factory.InitWithNewPipeAndPassReceiver();
  return base::MakeRefCounted<network::WrapperSharedURLLoaderFactory>(
      std::move(factory));
}

}  // namespace xrio

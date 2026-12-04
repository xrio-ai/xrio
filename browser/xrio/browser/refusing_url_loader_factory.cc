// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/refusing_url_loader_factory.h"

#include "services/network/public/cpp/not_implemented_url_loader_factory.h"
#include "services/network/public/cpp/wrapper_shared_url_loader_factory.h"

namespace xrio {

scoped_refptr<network::SharedURLLoaderFactory>
CreateRefusingURLLoaderFactory() {
  return base::MakeRefCounted<network::WrapperSharedURLLoaderFactory>(
      network::NotImplementedURLLoaderFactory::Create());
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/model_manifest_update.h"

#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "components/component_updater/component_installer.h"

namespace xrio {

ModelManifestUpdate::ModelManifestUpdate(
    component_updater::ComponentUpdateService& service,
    scoped_refptr<component_updater::ComponentInstaller> installer,
    const std::string& identifier,
    base::OnceClosure update)
    : service_(service) {
  CHECK(update);
  installer->Register(
      base::BindOnce(
          [](base::WeakPtr<ModelManifestUpdate> self,
             const component_updater::ComponentRegistration& registration) {
            if (!self) {
              return false;
            }
            DCHECK_CALLED_ON_VALID_SEQUENCE(self->sequence_checker_);
            // Returning true lets the real installer publish cached files
            // without enrolling this component in automatic network checks.
            self->registration_ = registration;
            return true;
          },
          weak_ptr_factory_.GetWeakPtr()),
      base::BindOnce(&ModelManifestUpdate::OnDiscovered,
                     weak_ptr_factory_.GetWeakPtr(), std::move(update)),
      service_->GetRegisteredVersion(identifier),
      service_->GetMaxPreviousProductVersion(identifier));
}

ModelManifestUpdate::~ModelManifestUpdate() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
}

void ModelManifestUpdate::Request() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  requested_ = true;
  StartIfRequested();
}

void ModelManifestUpdate::OnDiscovered(base::OnceClosure update) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  update_ = std::move(update);
  StartIfRequested();
}

void ModelManifestUpdate::StartIfRequested() {
  if (!requested_ || !update_) {
    return;
  }
  CHECK(registration_);
  auto registration = std::move(*registration_);
  registration_.reset();
  auto update = std::move(update_);
  if (!service_->RegisterComponent(registration)) {
    // Normal installer registration also ends on failure. Keep that behavior
    // rather than adding a separate registration retry protocol.
    return;
  }
  std::move(update).Run();
}

}  // namespace xrio

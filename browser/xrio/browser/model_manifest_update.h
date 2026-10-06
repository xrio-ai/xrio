// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_MODEL_MANIFEST_UPDATE_H_
#define XRIO_BROWSER_MODEL_MANIFEST_UPDATE_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "components/component_updater/component_updater_service.h"

namespace component_updater {
class ComponentInstaller;
}

namespace xrio {

// Lets the installer publish cached files without enrolling the manifest in
// network updates until a model consumer requests them. The update service
// must outlive this object.
class ModelManifestUpdate {
 public:
  ModelManifestUpdate(
      component_updater::ComponentUpdateService& service,
      scoped_refptr<component_updater::ComponentInstaller> installer,
      const std::string& identifier,
      base::OnceClosure update);
  ~ModelManifestUpdate();

  ModelManifestUpdate(const ModelManifestUpdate&) = delete;
  ModelManifestUpdate& operator=(const ModelManifestUpdate&) = delete;

  // Requests normal updating once local discovery finishes. Repeated requests
  // leave the existing component updater responsible for subsequent checks.
  void Request();

 private:
  void OnDiscovered(base::OnceClosure update);
  void StartIfRequested();

  const raw_ref<component_updater::ComponentUpdateService> service_;
  std::optional<component_updater::ComponentRegistration> registration_;
  base::OnceClosure update_;
  bool requested_ = false;
  SEQUENCE_CHECKER(sequence_checker_);
  base::WeakPtrFactory<ModelManifestUpdate> weak_ptr_factory_{this};
};

}  // namespace xrio

#endif  // XRIO_BROWSER_MODEL_MANIFEST_UPDATE_H_

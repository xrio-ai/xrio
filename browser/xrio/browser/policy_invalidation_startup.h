// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_POLICY_INVALIDATION_STARTUP_H_
#define XRIO_BROWSER_POLICY_INVALIDATION_STARTUP_H_

#include "base/functional/callback.h"
#include "base/scoped_observation.h"
#include "components/policy/core/common/cloud/cloud_policy_client.h"
#include "components/policy/core/common/cloud/cloud_policy_core.h"

namespace xrio {

// Starts user-policy invalidations once a configured policy client is
// registered. Waiting avoids requesting push credentials for an unmanaged
// profile. Destroy this object before its callback target. Core destruction
// cancels the wait.
class PolicyInvalidationStartup : public policy::CloudPolicyCore::Observer,
                                  public policy::CloudPolicyClient::Observer {
 public:
  PolicyInvalidationStartup(policy::CloudPolicyCore* core,
                            base::OnceClosure start);
  ~PolicyInvalidationStartup() override;

  PolicyInvalidationStartup(const PolicyInvalidationStartup&) = delete;
  PolicyInvalidationStartup& operator=(const PolicyInvalidationStartup&) =
      delete;

 private:
  void OnCoreConnected(policy::CloudPolicyCore* core) override;
  void OnRefreshSchedulerStarted(policy::CloudPolicyCore* core) override;
  void OnCoreDisconnecting(policy::CloudPolicyCore* core) override;
  void OnCoreDestruction(policy::CloudPolicyCore* core) override;
  void OnRegistrationStateChanged(policy::CloudPolicyClient* client) override;

  void StartIfRegistered(policy::CloudPolicyClient* client);

  base::OnceClosure start_;
  base::ScopedObservation<policy::CloudPolicyCore,
                          policy::CloudPolicyCore::Observer>
      core_observation_{this};
  base::ScopedObservation<policy::CloudPolicyClient,
                          policy::CloudPolicyClient::Observer>
      client_observation_{this};
};

}  // namespace xrio

#endif  // XRIO_BROWSER_POLICY_INVALIDATION_STARTUP_H_

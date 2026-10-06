// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/policy_invalidation_startup.h"

#include <utility>

#include "base/check.h"

namespace xrio {

PolicyInvalidationStartup::PolicyInvalidationStartup(
    policy::CloudPolicyCore* core,
    base::OnceClosure start)
    : start_(std::move(start)) {
  CHECK(core);
  CHECK(start_);
  core_observation_.Observe(core);
  if (core->client()) {
    OnCoreConnected(core);
  }
}

PolicyInvalidationStartup::~PolicyInvalidationStartup() = default;

void PolicyInvalidationStartup::OnCoreConnected(policy::CloudPolicyCore* core) {
  client_observation_.Observe(core->client());
  StartIfRegistered(core->client());
}

void PolicyInvalidationStartup::OnRefreshSchedulerStarted(
    policy::CloudPolicyCore* core) {}

void PolicyInvalidationStartup::OnCoreDisconnecting(
    policy::CloudPolicyCore* core) {
  // The client is destroyed after this notification. Keep observing the core
  // so enrollment can still start invalidations after a later connection.
  client_observation_.Reset();
}

void PolicyInvalidationStartup::OnCoreDestruction(
    policy::CloudPolicyCore* core) {
  core_observation_.Reset();
}

void PolicyInvalidationStartup::OnRegistrationStateChanged(
    policy::CloudPolicyClient* client) {
  StartIfRegistered(client);
}

void PolicyInvalidationStartup::StartIfRegistered(
    policy::CloudPolicyClient* client) {
  if (!client->is_registered()) {
    return;
  }
  client_observation_.Reset();
  core_observation_.Reset();
  std::move(start_).Run();
}

}  // namespace xrio

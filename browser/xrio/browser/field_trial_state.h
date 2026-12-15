// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_FIELD_TRIAL_STATE_H_
#define XRIO_BROWSER_FIELD_TRIAL_STATE_H_

#include "base/feature_list.h"

namespace xrio {

// Registers, as client-side field trials, the state Chrome's stable
// configuration gives every Windows and Linux user of this version, for the
// features pages can see. Child processes inherit it with the rest of the
// field-trial state. A feature already overridden, as by a command-line
// switch, keeps that override, as it would over Chrome's own configuration.
void RegisterFieldTrialState(base::FeatureList& feature_list);

// Registers `feature` in `state` through a field trial of its own, as
// RegisterFieldTrialState registers each of its features, for a feature of a
// layer this code cannot depend on. A feature already overridden, as by a
// command-line switch or another trial, keeps that override.
void RegisterFeatureState(base::FeatureList& feature_list,
                          const base::Feature& feature,
                          base::FeatureList::OverrideState state);

}  // namespace xrio

#endif  // XRIO_BROWSER_FIELD_TRIAL_STATE_H_

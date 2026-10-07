// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_permissions.h"

#include "base/values.h"
#include "components/content_settings/core/browser/content_settings_registry.h"
#include "components/content_settings/core/browser/website_settings_info.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/prefs/pref_service.h"

namespace xrio {

void InitializeSessionNotificationPreferences(PrefService& preferences) {
  const auto* info = content_settings::ContentSettingsRegistry::GetInstance()
                         ->Get(ContentSettingsType::NOTIFICATIONS)
                         ->website_settings_info();
  // An explicit empty overlay also prevents later parent changes from reaching
  // this Session. Clearing the preference would expose the parent again.
  preferences.SetDict(info->pref_name(), base::DictValue());
}

}  // namespace xrio

// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_permissions.h"

#include "base/values.h"
#include "components/content_settings/core/browser/content_settings_registry.h"
#include "components/content_settings/core/browser/website_settings_info.h"
#include "components/content_settings/core/browser/website_settings_registry.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/permissions/permission_decision_auto_blocker.h"
#include "components/permissions/permission_util.h"
#include "components/prefs/pref_service.h"

namespace xrio {

namespace {

// Whether `type`'s per-site entries are permission decisions: every permission
// Chromium answers or embargoes, its device and file guards, the file picker's
// read guard and automatic downloads, which Chromium's own lists leave out but
// pages read as permissions, and the embargoes themselves. Cookies, scripts,
// images, pop-ups and the other site settings are not.
bool IsPermissionSetting(ContentSettingsType type) {
  return permissions::PermissionDecisionAutoBlocker::IsEnabledForContentSetting(
             type) ||
         permissions::PermissionUtil::IsGuardContentSetting(type) ||
         type == ContentSettingsType::FILE_SYSTEM_READ_GUARD ||
         type == ContentSettingsType::AUTOMATIC_DOWNLOADS ||
         type == ContentSettingsType::PERMISSION_AUTOBLOCKER_DATA;
}

}  // namespace

void InitializeSessionPermissionPreferences(PrefService& preferences) {
  // The content settings join the website settings when their registry is
  // first made.
  content_settings::ContentSettingsRegistry::GetInstance();
  for (const content_settings::WebsiteSettingsInfo* info :
       *content_settings::WebsiteSettingsRegistry::GetInstance()) {
    if (IsPermissionSetting(info->type())) {
      // An explicit empty overlay also prevents later parent changes from
      // reaching this Session. Clearing the preference would expose the
      // parent again.
      preferences.SetDict(info->pref_name(), base::DictValue());
    }
  }
}

}  // namespace xrio

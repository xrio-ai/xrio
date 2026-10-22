// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_site_settings.h"

#include "base/values.h"
#include "components/content_settings/core/browser/content_settings_registry.h"
#include "components/content_settings/core/browser/website_settings_info.h"
#include "components/content_settings/core/browser/website_settings_registry.h"
#include "components/prefs/pref_service.h"

namespace xrio {

void InitializeSessionSiteSettings(PrefService& preferences) {
  // The content settings join the website settings when their registry is
  // first made.
  content_settings::ContentSettingsRegistry::GetInstance();
  // Every registered type, those Chromium never inherits included, so that no
  // type a page can observe, or a later version adds, is left to inherit.
  for (const content_settings::WebsiteSettingsInfo* info :
       *content_settings::WebsiteSettingsRegistry::GetInstance()) {
    // An explicit empty overlay also prevents later parent changes from
    // reaching this Session. Clearing the preference would expose the
    // parent again.
    preferences.SetDict(info->pref_name(), base::DictValue());
  }
}

}  // namespace xrio

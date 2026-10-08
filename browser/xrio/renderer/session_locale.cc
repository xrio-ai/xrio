// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/session_locale.h"

#include "base/check.h"
#include "base/i18n/icubridge/default_icu_locale.h"
#include "ui/base/resource/resource_bundle.h"
#include "xrio/common/session_locale.h"
#include "xrio/common/session_locale_pack.h"
#include "xrio/common/session_locale_validation.h"

namespace xrio {

void InitializeSessionLocale() {
  if (const auto locale = GetSessionLocale()) {
    auto& resources = ui::ResourceBundle::GetSharedInstance();
    if (resources.GetLoadedLocale() != *locale) {
      CHECK(resources.ReloadLocaleResources(*locale) == *locale);
    } else {
      // Direct startup may already have loaded it; inherited equal packs need
      // no replacement. Close any redundant preload descriptor in either case.
      TakeSessionLocalePack();
    }
    // The legacy UI setter remaps Spanish tags. The exact native setter also
    // keeps Chromium's locale holder current for temporary override resets.
    const auto language_tag = ParseSessionLocale(*locale);
    CHECK(language_tag);
    base::i18n::SetDefaultIcuLocale(base::i18n::DefaultIcuLocaleSetterKey(),
                                    *language_tag);
  }
}

}  // namespace xrio

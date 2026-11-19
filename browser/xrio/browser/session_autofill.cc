// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_autofill.h"

#include "components/autofill/core/common/autofill_prefs.h"
#include "components/prefs/pref_service.h"

namespace xrio {

void TurnOffSessionAutofill(PrefService& preferences) {
  // Written to the Session's overlay, these leave the regular profile's
  // settings as they are, and hide its later changes.
  preferences.SetBoolean(autofill::prefs::kAutofillProfileEnabled, false);
  preferences.SetBoolean(autofill::prefs::kAutofillCreditCardEnabled, false);
}

}  // namespace xrio

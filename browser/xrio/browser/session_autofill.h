// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_AUTOFILL_H_
#define XRIO_BROWSER_SESSION_AUTOFILL_H_

class PrefService;

namespace xrio {

// Turns autofill off in a Session. Chromium gives every off-the-record
// profile the regular profile's autofill data, so without this a Session's
// page would preview a person's saved addresses, cards and typed values in
// its fields after a click and an arrow key.
//
// It writes off, in the Session's own preferences, the two settings a person
// turns off in Chrome's settings, which the Session's autofill client reads:
// one for addresses, typed values and Autofill AI's filling, the other for
// cards. The other kinds Chromium shares follow the regular profile's
// settings instead, and reach no page of a browser the Engine starts: IBANs,
// which Chromium lists only where its optimization hints allow, and such a
// browser fetches none; loyalty cards, which come only from a signed-in
// profile's Google Wallet; and merchant promo codes and one-time passwords,
// which Chromium does not offer off the record. A page's own datalist still
// lists its options.
void TurnOffSessionAutofill(PrefService& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_AUTOFILL_H_

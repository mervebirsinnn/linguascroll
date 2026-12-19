# iOS build preparation — 2026-11-28

The chat workspace (`LinguaScroll`, HEAD `15be44e`) predates TestFlight build 5. Do not build it as an iOS release: it lacks the released Apple sign-in and Google iOS configuration.

Use the existing clean `../LinguaScroll-build` checkout at `5fd57c1`, matching TestFlight 1.0.0 (5). That source already includes iOS RevenueCat keys, StoreKit product filtering, introductory eligibility and pricing, and store-specific cancellation text. Earlier Android-only findings applied to the stale workspace, not the uploaded binary. The speculative changes in this chat were reverted.

Verified before requesting build 6:
- EAS project: `4d8ec368-3e8d-4936-ba44-dcc4da3f8073` (`@mervebbrsn/mobile`).
- Bundle identifier: `app.looplish.mobile`.
- Production environment contains the iOS RevenueCat public SDK key and Google iOS client ID; platform release validation passes.
- 53 purchase/paywall tests and 26 release configuration tests pass; mobile TypeScript passes.
- Independent reviewer confirmed using the existing build checkout avoids regressions.

The user updated Apple/RevenueCat credentials and offering packages. Their current remote product mapping and real-device StoreKit availability have not been independently verified. After the new build is submitted and processed in TestFlight, validate price loading, purchase, restore, and subscription management on an iPhone. Capture the actual paywall for App Store subscription review only after it works.

## Build 7: native subscription management

Implemented in the active `../LinguaScroll-build` checkout, not this stale workspace:
- iOS opens `Purchases.showManageSubscriptions()` instead of an external production subscriptions URL. Native errors remain visible and do not redirect sandbox users back to the production list.
- Account screen invokes the iOS sheet without an overlapping React Native modal; Android retains its existing flow.
- After the native sheet dismisses, backend status is refreshed even without an AppState event, with account-change guards.
- 38 gateway tests, 12 account-hook tests, 10 account-screen tests, mobile typecheck and test typecheck passed. Independent read-only review found no blocker.
- EAS build: `c33e0b00-9237-4610-95c5-358f7f161935`, version 1.0.0 (7).
- Real-device acceptance remains: open management in TestFlight, confirm sandbox subscription is listed, cancel renewal through Apple, then confirm updated renewal status while access lasts through expiry.

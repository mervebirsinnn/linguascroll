# Release readiness — 2026-12-11

Source checked: clean `../LinguaScroll-build` checkout, branch
`codex/dictionary-gloss-completion`, commit `5078bb8`. This file records
verification results, not a production release approval. The current
`LinguaScroll` checkout is older (`15be44e`) and has unrelated user changes.

## Verified locally

- Mobile release configuration tests: 26/26 passed in the build checkout.
- iOS bundle ID is `app.looplish.mobile`; Apple Sign In is configured in the
  native app config and tablet support is off.
- Production EAS config enables both passages and Cabin Crew on iOS and Android.
- API migration files are present through `0024`.

## Work before release

1. Implement a CLI caller for `gloss-review-pipeline.ts` in the build branch.
   Its batch planning, judge and quota detection functions currently have only
   test callers. `staged-video-dictionary.ts` is a separate per-video workflow;
   it does not make `verified`/`held` decisions. Run the new workflow with a
   durable checkpoint, review held rows, and apply only reviewed verified rows
   using the documented backup and plan-hash steps.
2. Bring the STT drafts and source media for `cosmos-urun-tanitimi` and
   `cosmos-nasil-calisir` from this older checkout into the intended release
   content workspace. Both are absent from the build checkout. Gemini returned
   a daily-quota 429 during a real enrichment attempt on 2026-12-11. Resume
   after the quota resets; review enrichment, attribution and media, then run
   the animation check before publication.
3. Check production migrations, API deployment and EAS production environment
   against the intended build. The local shell lacks production env values;
   that alone does not prove EAS is misconfigured.
4. On a real device, verify Apple and Google sign-in, displayed subscription
   prices, purchase, restore, subscription management and account deletion.
   Verify passages and Cabin Crew because both are enabled in current EAS
   production configuration.
5. Confirm App Store Connect privacy answers, products, offering mappings,
   screenshots and review details in their live consoles. Existing checklists
   refer to build 2 and cannot establish the current status.
6. Verify production passage inventory and publication rights before exposing
   content. The build checkout contains 108 original passage JSON packs, while
   this older checkout contains 12. Publishing from the wrong checkout could
   regress the content inventory. The checked-in New Scientist notes say its eight packs were not
   uploaded and rights approval remains open. Do not infer live inventory from
   those dated notes alone.

Do not use `docs/release-ios-1.0.0.md` or `docs/ios-release-checklist.md` as
current acceptance evidence without updating their build numbers and feature
flags. The release plan says Cabin Crew is disabled, while current `eas.json`
enables it for both platforms.

This report is stored in the older checkout. Move the reviewed report to the
chosen release branch before using it as the release record.

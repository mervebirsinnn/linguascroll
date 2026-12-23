# LinguaScroll agent memory

Use this as a routing map, then query the local symbol index and open only the relevant source sections. Existing `AGENTS.md`, `CLAUDE.md`, and `apps/mobile/{AGENTS,CLAUDE}.md` remain authoritative for their scopes. This file is a compact pointer, not a replacement for those rules. Facts below were checked against source on 2026-12-03; verify affected symbols before edits.

## Architecture and responsibilities

| Area | Entry points and responsibility |
| --- | --- |
| Shared contract | `packages/shared-types/src/index.ts` exports Zod wire schemas and inferred types. Build this package after contract changes. |
| API | `apps/api/src/app.module.ts`: NestJS composition, Zod environment validation. Feature modules keep HTTP in controllers, orchestration in services, Drizzle/SQL in repositories, tables in `*.schema.ts`. `database/database.module.ts` supplies the shared DB connection. |
| Feed | `feed/feed.service.ts`, `personalization/`: rank and interleave video/quiz session once, freeze it in an HMAC signed cursor, resolve each page in batches. `VideosService` returns base video; `FeedService` adds per-user vocabulary. |
| Mobile | `apps/mobile/src/features/`: Expo/React Native features, thin API wrappers, pure state-transition helpers for complex hooks. `src/shared/api-base-url.ts` owns the public API URL. |
| Media/content | `content-admin/` handles protected upload, STT, enrichment, publish. `apps/media-worker/` serves R2 through a read-only Worker binding. `scripts/stt/` is an offline draft transcription tool. |

## API and service routing

2026-12-24 — Reading answers reset on re-entry after at least ten minutes away from Reading. The app stores explicit departures per account. Level switches and shorter absences preserve answers. Authenticated GET `/passages/answers/reset-cutoff` issues a server timestamp. The app persists that cutoff before DELETE `/passages/answers?before=<epoch-ms>` and reuses it on retries. Deploy the API before distributing the mobile build.

| HTTP path | Controller / service |
| --- | --- |
| `GET /health` | `app.controller.ts` |
| `GET /me`, `DELETE /account` | `users`, `auth/account-deletion` |
| `GET /feed` | `feed/feed.controller.ts` → `FeedService` |
| `POST /videos/:videoId/watch-events` | `videos` |
| `POST /quizzes/:quizId/answer` | `quizzes` |
| `GET /passages`, `POST /passages/questions/:questionId/answer` | `passages` |
| `/words/saved-glosses`, `/words/:wordId/saved`, `/words/glosses`, `/words/saved`, `/words/review`, `/words/:wordId/review`, `/words/progress` | `words` (inspect controller for verbs) |
| `POST /videos/:videoId/playback-access`, `GET /subscriptions/status`, `POST /subscriptions/refresh` | `subscriptions` → `SubscriptionsService` |
| `/content-admin/videos/{upload,:contentId/process-stt,:contentId/enrich,:contentId/publish}` | `content-admin` (all POST; secret guard) |

## Database relationships

Drizzle table definitions live beside features in `apps/api/src/**/*.schema.ts`; `apps/api/drizzle.config.ts` discovers them. Core graph: `users` → watch events, quiz answer events, saved words, word review events, feedback, passage answers, and free video selections; `videos` → transcript segments, video words, watch events, feedback, free video selections; transcript segments → quizzes, segment glosses, learning points; quizzes → options and answer events; `words` ↔ videos through `video_words` and ↔ passages through `passage_words`; passages → word spans, questions → options. `user_saved_words` can reference a source segment, passage, or passage span. Check specific `references()` and delete behavior in the relevant schema before migration work.

## Identity, access, and payments

Mobile starts with anonymous Firebase auth; Google sign-in links to the same Firebase UID. `identity/auth-gateway.ts` owns Firebase/Google SDK calls, and `identity/auth-headers.ts` attaches the ID token. API `FirebaseAuthGuard` verifies the token and maps the UID to a backend user; user IDs in request bodies are not authority. Account deletion spans backend and Firebase. `SubscriptionsService` is the access policy: a gate flag, ten persistent free preview videos across feed scopes, or verified RevenueCat entitlement. Playback access is checked at `/videos/:videoId/playback-access`; the feed allowance alone is not authorization. RevenueCat REST is queried by backend, with short in-memory TTLs and explicit refresh after purchase/restore. Mobile uses `react-native-purchases`; a local purchase result alone does not grant backend access. There is no subscription webhook in the inspected service. Inspect current service and tests before modifying this policy.

Cancelling renewal preserves Premium through the entitlement expiry. `SubscriptionsService` caps positive cache entries at that expiry for playback, feed, and other Premium access checks.

## Deployment and testing

API uses Postgres, Zod checked environment, and a Render-style `PORT` setting; `apps/api/docker-compose.yml` is local Postgres. Media uses Cloudflare R2 plus `apps/media-worker/wrangler.toml` Worker binding; `apps/mobile/eas.json` defines EAS build profiles. Local media fallback is described in `CLAUDE.md`, but current signed/R2 behavior must be verified in `videos/` before media changes. No repository deployment manifest was identified in this targeted check; inspect the deployment task's relevant files and external configuration if needed.

Run mobile EAS commands from `apps/mobile`, whose Expo project ID differs from the repository root's. The mobile profiles share a pnpm version that must match the root `packageManager` for EAS's frozen workspace install.

On 2026-12-17, the 12 general videos published on 2026-12-12 received 1,098 contextual subtitle glosses. All 12 returned the expected word, lemma, and gloss pairs through production `/words/glosses-v2`. The insert plan and rollback keys are under `output/recent-gloss/`.

On 2026-12-17, 634 missing contextual subtitle glosses were added to 29 Grammar Practice (`cabincrew`) videos. After the ten-minute API cache expired, both glossary endpoints together returned full coverage (2,016 keys) in the 187 repaired segments, including all 634 new rows. Rollback keys and the subtitle snapshot are under `output/grammar-gloss/`.

The feed header in `.ios-build-work/apps/mobile/src/features/feed/components/Feed.tsx` wraps complete action buttons onto a new row when width is limited. This addresses the large-text layout seen on a Xiaomi running the Play-distributed Android build 11. The change needs a new mobile build for device verification.

API tests: `*.spec.ts` pure unit, `*.integration.spec.ts` real test DB, `*.e2e-spec.ts` HTTP plus DB. Jest is serial because DB tests share `TEST_DATABASE_URL`. Mobile uses Jest and `typecheck`/`typecheck:test`; media Worker has `apps/media-worker/test/media.test.mjs`. Run the narrow relevant spec first, then package typecheck where needed. Avoid a whole-suite run for unrelated agent-infrastructure edits.

## Decisions and current status

Preserve the controller/service/repository split, shared Zod contract, frozen cursor plan, batched feed reads, and backend-only access decisions. Turkish rationale comments in source document important tradeoffs; read the relevant symbol's comment before changing it. As of 2026-12-03 this is an active working tree with pre-existing uncommitted changes, including mobile config, content JSON, and handoff/release notes. Treat those as user work; check `git status --short` at session start and never reset them. Deployment and release readiness are not asserted here; `docs/ios-release-readiness.md` and `docs/handoff-claude-codex.md` are task-specific handoff sources when relevant.

## Session handoff and upkeep

At session start, read the applicable `AGENTS.md`, check working-tree status, refresh the local index incrementally, and query it before source reads. Open this map only when its section helps the task; never load every memory document by default. At handoff, record only new decisions, changed paths, verification results, unresolved issues, and the next symbol or file to inspect in a short task note. After a code change, update only affected facts here and refresh the index; do not append session transcripts. If a fact conflicts with source, inspect the relevant source and correct the map. Full source inspection remains available for correctness, security, and debugging. Keep secrets, generated output, media, dependencies, and large content JSON out of agent context.

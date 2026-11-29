# PR 140 release QA evidence

QA checkout initially tested: `2bb316983cc9b5ad4fdaf1b3713f9654e4048d15`. Benchmark-only driver commits: `6f358412a216be7fac451c8aef6228c0ee580dde` and `a23af0d5d22fdb019fdac115cd8bb1ad395e6b4d`. This record reports evidence for the listed SHAs only; it does not mark the F01-F32 matrix green.

## Migration `20261121202803`

Source database was the already-running isolated local project `lamilia-ux127-20261121-a1` on loopback ports 55421/55422. Read-only source query returned ledger row `20261121202803`, both overloads `community_finalize_upload(uuid,uuid,uuid)` and `community_finalize_upload(uuid,uuid,uuid,integer,integer)`, `image_width` and `image_height`; `community_artworks` row count was 0. No shared project reset or source DB write was performed.

Source snapshot command (selected output only; no keys or status JSON):

```sh
docker exec supabase_db_lamilia-ux127-20261121-a1 psql -U postgres -d postgres -Atqc \
  "select version from supabase_migrations.schema_migrations where version='20261121202803';
   select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname='public' and p.proname='community_finalize_upload' order by 1;
   select column_name from information_schema.columns where table_schema='public'
     and table_name='community_artworks' and column_name in ('image_width','image_height') order by 1;
   select count(*) from public.community_artworks;"
```

A disposable DB named `qa_pr140_migration` was made from `postgres` using these commands:

```sh
docker exec supabase_db_lamilia-ux127-20261121-a1 \
  createdb -U postgres -T template0 qa_pr140_migration
docker exec supabase_db_lamilia-ux127-20261121-a1 \
  pg_dump -U postgres -Fc -d postgres \
  | docker exec -i supabase_db_lamilia-ux127-20261121-a1 \
      pg_restore -U postgres -d qa_pr140_migration \
      --no-owner --no-acl --no-privileges --exclude-schema=vault --exit-on-error
```

The clone was changed to the pre-migration state by running:

```sh
docker exec supabase_db_lamilia-ux127-20261121-a1 \
  psql -v ON_ERROR_STOP=1 -U postgres -d qa_pr140_migration \
  -c "ALTER TABLE public.community_artworks DROP CONSTRAINT community_artworks_image_dimensions_valid; ALTER TABLE public.community_artworks DROP COLUMN image_width, DROP COLUMN image_height; DROP FUNCTION public.community_finalize_upload(uuid,uuid,uuid,integer,integer); DELETE FROM supabase_migrations.schema_migrations WHERE version='20261121202803';"
```

The three-argument function from `20261026204919_community_uploads.sql` was retained. Exact migration applied to the clone:

```sh
docker exec -i supabase_db_lamilia-ux127-20261121-a1 \
  psql -v ON_ERROR_STOP=1 -U postgres -d qa_pr140_migration \
  < supabase/migrations/20261121202803_community_artwork_dimensions.sql
```

Result: `ALTER TABLE`, `CREATE FUNCTION`, `REVOKE`, `GRANT`. In one SQL transaction on the clone, created a confirmed Auth user, adult opted-in profile, published product, unlock, and two stored reservations. Under `SET ROLE service_role`, actual old three-argument RPC created artwork with NULL dimensions; new five-argument RPC created artwork with 320x240 dimensions; invalid 0x240 call was rejected with SQLSTATE 22023. Fixture transaction ended with `ROLLBACK`. Source and clone privilege checks returned service_role EXECUTE=true and anon/authenticated EXECUTE=false for both overloads. `pg_restore --no-acl` omits existing grants, so only source-equivalent service_role schema/function/table grants needed by this transaction were restored on the disposable clone. The clone was dropped with `dropdb --force qa_pr140_migration`; read-only verification returned clone count 0, source ledger row still present, source artwork count still 0.

The behavioral transaction used stable synthetic UUIDs `9c000000-0000-4000-8000-000000000001` (actor), `...0002` (product), `...0011` / `...0012` (reservation keys), and corresponding lease UUIDs ending `...0011` / `...0012`. Each reservation had an isolated `community/<actor>/<idempotency-key>` path, provider `supabase`, WebP content type, `state='stored'`, and a 64-character synthetic fingerprint. The SQL assertions recorded `NOTICE: old/new writes, NULL legacy dimensions, valid dimensions and invalid-dimension rejection passed`. The committed migration file is the source of truth for the expanded function definitions and dimension constraint.

Privilege checks on source were run with `has_function_privilege` for service_role/authenticated/anon on each overload and returned `t|f|f|t|f|f`. Since the clone restore intentionally omitted ACLs, the following exact source-equivalent privileges were applied to that clone only before RPC execution:

```sql
GRANT USAGE ON SCHEMA private TO service_role;
GRANT EXECUTE ON FUNCTION private.community_actor_is_verified(uuid) TO service_role;
GRANT SELECT ON public.community_profiles, public.products, public.user_product_unlocks,
  public.community_upload_reservations TO service_role;
GRANT UPDATE ON public.community_upload_reservations, public.community_profiles,
  public.products TO service_role;
GRANT INSERT, SELECT ON public.community_artworks TO service_role;
REVOKE ALL ON FUNCTION public.community_finalize_upload(uuid,uuid,uuid)
  FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.community_finalize_upload(uuid,uuid,uuid) TO service_role;
```

Limits: this validates the migration on an isolated SQL clone with real old/new function writes; it does not claim a Production migration, a fresh Supabase stack replay, or old application HTTP runtime compatibility.

## Executed checks

| Check | Result | Exact command / evidence |
| --- | --- | --- |
| Focused PR behavior unit tests | PASS, 2 files / 9 tests | `npx vitest run src/components/product-video-preview.behavior.test.tsx src/components/product-video-preview.test.tsx --maxWorkers=1 --reporter=dot` |
| Full Vitest | FAIL, first run 159 passed / 2 skipped / 2 failed | `npm test -- --reporter=dot`; two ProductEditor retry cases timed out at 5s while a duplicate invocation briefly overlapped. Focused PR tests passed sequentially. |
| Production build | FAIL after compile/typecheck/static generation | `npm run build` with isolated Supabase env; Next 16.4.3 then threw `SecurityFatalError` for a known vulnerability. `.next/BUILD_ID` was created. No advisory checker bypass was used. |
| Real Supabase WebKit F15-F17 | PASS, 1 passed / 1 local-demo case skipped | `npx playwright test --config=playwright.ux127-supabase.config.ts --project=webkit-mobile --grep='F17'` plus `RUN_ISSUE_127_PRODUCT_MEDIA_E2E=1`, guarded project/status, and current loopback TLS certificate. Run `supabase-media-5a65281a-b5fb-409a-894e-9c10a0e87ff9`, SHA `2bb316983cc9b5ad4fdaf1b3713f9654e4048d15`, cleanup verified. Six screenshots and provenance: `docs/verification/issue-127/supabase-media-webkit-mobile-30ea21eb4833f746-*.png` and `test-results/issue-127-supabase-media-F-19311-ecoverable-pending-playback-webkit-mobile/supabase-media-provenance.json`. |
| Benchmark baseline, first driver | FAIL, 2 failed / 4 passed | Run `qa140-baseline-79df-20261129`; all-request drain blocked on a nonsettling unlock prefetch. Superseded only as a harness attempt; preserved under `/home/mateusz/.cache/lamilia-release-140/benchmark/baseline/results/`. |
| Benchmark baseline, refined driver | FAIL, 2 failed / 4 passed in 3.8m | Run `qa140-baseline-refined-79df-20261129`, baseline app SHA `79df809db41ca824913719e91eaea4c5a3132fb4`, 3 rounds Chromium/mobile. Remaining failure: Chromium catalog/about network assertion classified one `/_next/image` failure as unresolved. All mobile journeys and Chromium product passed; metrics exist for all journeys. Output: `/home/mateusz/.cache/lamilia-release-140/benchmark/baseline-refined/results/`. No candidate comparison was run from this failed baseline. |

## F01-F32 test map

The primary run selectors are the Playwright file and title below. “Shared/browser evidence” means the file contains the closest broad acceptance checks but the individual F number is not present in the test title. A selector mapping is not a PASS claim. Supabase campaign cases run through `playwright.ux127-supabase.config.ts` and remain skipped unless the per-file flag is set; local demo cases use `playwright.ux127-local.config.ts`.

| F | Playwright file / test title | Runtime flag / note |
| --- | --- | --- |
| F01 | `issue-127-reader-flows.spec.ts` — `F01 real guarded mail sink acceptance and timeout/retry keep the draft` | `RUN_ISSUE_127_CONTACT_E2E=1`; local demo and guarded mail sink |
| F02 | `issue-127-browser-evidence.spec.ts` — `clean primary responsive long-title navigation, keyboard and reduced-motion evidence` | `RUN_ISSUE_127_BROWSER_EVIDENCE=1`; shared pending-navigation geometry |
| F03 | `issue-127-navigation.spec.ts` — `F03 menu selection keeps visible feedback after the menu exits` | No per-file flag; run selected navigation campaign |
| F04 | `issue-127-navigation.spec.ts` — `F04 tall card confirms a top-cover tap inside the visible cover` | No per-file flag; run selected navigation campaign |
| F05 | `issue-127-browser-evidence.spec.ts` — `clean primary real public Club list, artwork and creator cold/warm feedback and ON HTML proof` | `RUN_ISSUE_127_BROWSER_EVIDENCE=1` |
| F06 | `issue-127-reader-flows.spec.ts` — `F06 Club retains real artwork through rapid filters, an injected failure and retry` | `RUN_ISSUE_127_READER_E2E=1` |
| F07 | `issue-127-reader-flows.spec.ts` — `F07 F10 F23 catalog Enter, all filter context, Back and native GET` | `RUN_ISSUE_127_READER_E2E=1` |
| F08 | `issue-127-browser-evidence.spec.ts` — `clean primary real success toast wraps at320, survives modal keyboard focus and persists its operation` | `RUN_ISSUE_127_BROWSER_EVIDENCE=1` |
| F09 | `issue-127-browser-evidence.spec.ts` — responsive long-title navigation/keyboard/reduced-motion test | `RUN_ISSUE_127_BROWSER_EVIDENCE=1`; shared control geometry, no separate F09 title |
| F10 | `issue-127-reader-flows.spec.ts` catalog test; `issue-127-catalog-geometry.spec.ts` — `R5 F10 actual 0/1/7-category shell and 3/4/5-column results keep measured geometry` | `RUN_ISSUE_127_READER_E2E=1`; geometry test also `RUN_ISSUE_127_CATALOG_GEOMETRY_E2E=1` on guarded local demo |
| F11 | `issue-127-route-recovery.spec.ts` — `F11 real <campaign> route query failure offers Retry and recovers actual content` | `RUN_ISSUE_127_ROUTE_RECOVERY_E2E=1` |
| F12 | `issue-127-community-media.spec.ts` — feature ON and feature OFF variant role/revocation tests | `RUN_ISSUE_127_MEDIA_E2E=1`; OFF test separately `RUN_ISSUE_127_MEDIA_OFF_E2E=1` |
| F13 | `issue-127-branding.spec.ts` — `F13-F14 real home branding ...` | `RUN_ISSUE_127_BRANDING_E2E=1` |
| F14 | `issue-127-branding.spec.ts` — same responsive DPR branding campaign | `RUN_ISSUE_127_BRANDING_E2E=1` |
| F15 | `issue-127-media.spec.ts` and `issue-127-supabase-media.spec.ts` — `F15-F17 ...` | Supabase: `RUN_ISSUE_127_PRODUCT_MEDIA_E2E=1`; local demo case guarded by disposable target check |
| F16 | Same F15-F17 media test files; fixed gallery geometry assertions | Same as F15 |
| F17 | Same F15-F17 media test files; Range, first decoded motion, pending/retry and mobile inline playback | Same as F15; actual WebKit Supabase run above passed on SHA 2bb3169 |
| F18 | `issue-127-reader-flows.spec.ts` — `F18 core book is usable while real reader query waits, fails, and recovers` | `RUN_ISSUE_127_READER_E2E=1` |
| F19 | `issue-127-browser-evidence.spec.ts` — public Club rendered HTML and `issue-50-about.spec.ts` — About settings/render | Shared/public content evidence; no dedicated F19 title |
| F20 | `unlock-funnel.spec.ts` — legacy QR context, guest/auth/verification resume, Library/download, invalid/already-unlocked state | Existing local E2E suite; no `RUN_ISSUE_127_*` flag |
| F21 | `issue-127-reader-flows.spec.ts` — F28 metadata/public titles; product-title and accessibility coverage in that reader flow | Local browser run; no dedicated F21 title |
| F22 | `issue-50-about.spec.ts` — About selection/render and Author destination; `issue-127-browser-evidence.spec.ts` — Club/creator rendering | Local + guarded public Club evidence; no dedicated F22 title |
| F23 | `issue-127-reader-flows.spec.ts` — combined F07/F10/F23 catalog state, Back and native GET test | `RUN_ISSUE_127_READER_E2E=1` |
| F24 | `issue-127-reader-flows.spec.ts` — `F24 F25 real role fixtures open private files directly and explain sharing readiness` | `RUN_ISSUE_127_READER_E2E=1` |
| F25 | Same F24/F25 real role fixture test; Club onboarding/account states | `RUN_ISSUE_127_READER_E2E=1` |
| F26 | `unlock-funnel.spec.ts` — registration and verification resume the unlock journey; login/registration status coverage | Existing local E2E suite; no per-file flag |
| F27 | `product-editor-ux.spec.ts` — product editor upload/save/reload and transport errors; `product-error-handling.spec.ts` — uploaded asset save | Existing product-editor browser projects; no dedicated F27 title/flag found |
| F28 | `issue-127-reader-flows.spec.ts` — `F28 rendered public page titles are unique, descriptive and include the brand once` | Local target; test skips non-loopback origin |
| F29 | `issue-127-owner-pagination.spec.ts` — `F29 owner reaches tied-timestamp artwork 52 and persists edit/delete with access isolation` | `RUN_ISSUE_127_OWNER_E2E=1` |
| F30 | `issue-127-admin-video.spec.ts` — multi-chunk PDF and actual 45-second video cancel/retry | `RUN_ISSUE_127_ADMIN_VIDEO_E2E=1` |
| F31 | `issue-127-admin-media.spec.ts` — `F31 real cloud Save failure retains uploaded bytes for retry and reload` | `RUN_ISSUE_127_ADMIN_E2E=1`; separate #141 actual TUS Save regression is in the admin candidate worktree |
| F32 | `issue-127-admin-media.spec.ts` — `F32 a late cover preflight cannot block or alter the submitted Save` | `RUN_ISSUE_127_ADMIN_E2E=1`, Chromium. Includes native image decode, real Storage and Server Action, and persistence readback. |

The 365-test/69-file listing from `npx playwright test --config=playwright.ux127-supabase.config.ts --list` is collection evidence only. Flags and the F01-F32 map do not imply that a campaign ran or passed.

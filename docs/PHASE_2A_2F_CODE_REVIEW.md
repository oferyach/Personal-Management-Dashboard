# Phase 2A–2F Code Review and Repair Instructions

Review date: 2026-11-27  
Reviewed branch/commit: `codex/phase1-recovery` at `a30899d`, plus the uncommitted 2F worktree  
Scope: review only; no implementation code was changed by the reviewer

## Verdict

Do **not** start packet 2G. Repair and re-gate 2A–2F first.

The code has good type safety, actor-scoped access patterns, bounded queries, migration tests, and unusually thoughtful recurrence tests. However, packet 2D was replaced with a different API-only deliverable, packet 2F is incomplete while `PROGRESS.md` says it is implemented, and the review found correctness and data-integrity defects not covered by the passing tests.

Overall grade: **C- (5.5/10), not ready for the next packet**.

| Area                       | Grade | Summary                                                                                                          |
| -------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------- |
| Security/RBAC intent       | B+    | Server-side authorization and cross-user isolation are generally designed well.                                  |
| Correctness/data integrity | C     | Several important boundary, recurrence, and transaction defects remain.                                          |
| Requirements completeness  | D     | 2D is not implemented; 2F lacks required API/form integration.                                                   |
| Tests                      | B-    | 222 tests pass, but critical scenarios are absent and “E2E” event tests use request APIs rather than visible UI. |
| Maintainability            | C     | Good comments/types, but `events.ts` and `recurrence.ts` are too large and contain mixed responsibilities.       |
| Project-state accuracy     | D     | The newest 2F progress entry describes a different architecture and nonexistent files/APIs.                      |

## Verification performed

| Check                           | Result                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------- |
| Targeted 2A–2F Vitest suites    | **126/126 passed** across 11 files                                           |
| Full Vitest suite               | **222/222 passed** across 28 files                                           |
| Coverage                        | 64.55% statements, 62.49% branches, 66.77% lines                             |
| TypeScript                      | Passed                                                                       |
| ESLint                          | Passed                                                                       |
| Prettier                        | **Failed**: `PROGRESS.md`                                                    |
| Production build                | **Not verified**: `EPERM` creating `.next/types/app/api/v1`                  |
| Playwright                      | Not run because a current production build was unavailable                   |
| Direct SQLite constraint probes | Invalid event timestamp and newline/colon recurrence rule were both accepted |

Passing tests do not override the contract gaps and missing cases below.

## Repair order

Implement these as small, separately verified commits in this order:

1. **R1 — restore truthful project state and complete 2D UI**
2. **R2 — repair event/date/query/transaction correctness**
3. **R3 — repair recurrence invariants and exception lifecycle**
4. **R4 — complete 2F API/form/agenda integration**
5. **R5 — improve shared tag/activity correctness and run the full gate**

Do not weaken tests, authorization, validation, or migration guarantees to make a gate pass. Do not rewrite migrations `0000`–`0004`; any database correction must be append-only.

## Blocking findings

### F-01 — Packet 2D was not implemented (P0)

Evidence:

- The binding packet contract in `docs/LOCAL_AI_ROADMAP.md:203-209` requires an agenda/list page, create/edit form, detail UI, delete confirmation, localized/mobile states, and a visible-control CRUD E2E workflow.
- `src/app/(shell)/calendar/page.tsx:11` still renders `PhasePlaceholder`.
- `tests/e2e/eventsAgenda.spec.ts` and `eventsApi.spec.ts` exercise `page.request`; they do not use the calendar UI.
- `PROGRESS.md:107-109` silently replaces the binding contract with an API-only “shared agenda read.”

Required fix:

- Implement exactly the original 2D UI contract before continuing recurrence UI work.
- Provide empty/loading/error states, Hebrew/English parity, RTL-safe layout, LTR date/time islands, accessible labels, keyboard operation, mobile behavior, and confirmation before delete.
- Replace the API-only 2D completion claim with an honest status until the UI is green.
- Add Playwright tests that perform create → view → edit → duplicate → delete through visible controls on desktop and mobile, including Hebrew RTL and English switching.

Acceptance: the calendar route no longer contains `PhasePlaceholder`, and the new E2E test fails if the visible form or list is removed.

### F-02 — Packet 2F is incomplete but recorded as implemented (P0)

Evidence:

- The 2F contract requires event create/read API integration, bounded occurrence expansion in reads, and recurrence fields in the existing form.
- No recurrence route or request schema exists; `/api/v1/events/agenda` still returns series rows without occurrence expansion.
- `PROGRESS.md:95` explicitly admits the required API, agenda, and form work is not done.

Required fix:

- Mark 2F `IN_PROGRESS`; do not commit it as complete.
- After F-01, extend create/update/read/list APIs and OpenAPI with a validated recurrence contract.
- Keep one persisted series row and return virtual occurrences only for the required bounded window.
- Add recurrence fields to the 2D form with localized validation and accessible controls.
- Add integration and visible-control E2E coverage for creating and reading a recurring event.

### F-03 — The newest 2F progress entry is fabricated/inapplicable (P0)

`PROGRESS.md:87-95` references nonexistent `src/schema.ts`, `src/db/migrations/000014_event_participants.ts`, `sqlite-sync`, `db.data.get`, `createSeriesRecurrence`, `recurrenceSeries.test.ts`, a 400-day horizon, and a 1000-occurrence limit. None match this repository. It also claims formatting/build gates that are not currently green.

Required fix: replace the entire 2F entry with concise facts from the actual files and commands. Never copy progress text from another project. Record 2F as incomplete and include the current build/format limitations.

## Event and persistence defects

### F-04 — Duplicating an all-day event fails (P1)

`duplicateEvent` passes stored UTC timestamps back to `normalizeTimes` with `allDay: true` (`src/lib/events.ts:688-700`), but the all-day path requires `YYYY-MM-DD` (`:204-258`).

Required fix: preserve all-day date semantics when duplicating. Add unit, integration, HTTP, and visible UI tests for duplicating a one-day and multi-day all-day event.

### F-05 — Event window queries omit overlapping events (P1)

`queryEvents` uses `start_at >= from AND start_at < to` (`src/lib/events.ts:773-774`). An event that starts before the window and ends inside or after it disappears from agenda/calendar reads.

Required fix: use interval overlap semantics (`start_at < to AND end_at > from`) while retaining deterministic pagination. Add boundary tests for ongoing timed events, multi-day all-day events, exact endpoints, and pagination where starts precede the window.

### F-06 — Attendee filtering excludes the owner (P1)

`participantClause` (`src/lib/events.ts:915`) checks only `event_participants`. Owners are attendees by the service’s own documented model but do not match `?attendee=<owner>`.

Required fix: separate “attendee” (owner OR invited participant) from “invited only.” Keep `/attending` semantics explicit, and test owner, participant, unrelated user, and privileged cross-user filtering.

### F-07 — Optimistic delete can remove tag links while leaving the event (P1)

In `deleteEvent` (`src/lib/events.ts:649-663`), tag links are deleted before the conditional event delete. If the event delete matches zero rows after a concurrent update, the transaction returns normally, commits the tag deletion, and only then throws `version_conflict`.

Required fix: make a zero-row event delete throw inside the transaction so it rolls back, or delete/check the event before deleting links in the same transaction. Add a two-connection race test proving the event and tag links remain unchanged on conflict.

### F-08 — Invalid calendar dates and malformed UTC text are accepted (P1)

- `requireDay` trusts `Date.parse`; Node normalizes `2026-02-29` and `2026-02-30` into March instead of rejecting them.
- The `events_*_utc_chk` GLOB (`src/db/schema/events.ts:79-84`) accepts strings such as `2026-11-25T09:00:00junkZ`; the direct SQLite probe confirmed this.

Required fix:

- Round-trip date fields to reject impossible days before normalization.
- Add service/API tests for non-leap February 29, February 30, invalid month/day, and offset timestamps.
- Add an append-only repair migration for strict stored timestamp invariants; do not edit `0003`.
- Add direct migration tests that insert malformed values and expect constraint failures.

### F-09 — Tag-link ownership is not the resource ownership it claims to be (P1)

`attachTag` writes `tag_links.owner_user_id = tag.owner_user_id` (`src/lib/tags.ts:309`), although the schema says this column is the resource owner. This diverges when a privileged actor tags another user’s event, and `tagsForResource` later filters the link by the caller (`:410`).

Required fix: define one invariant and enforce it end to end. Prefer resource ownership in `owner_user_id`; make the owning resource service supply/verify it, or disallow cross-owner tagging until a safe design exists. Test owner, shared user, administrator, and guessed resource IDs.

## Recurrence defects

### F-10 — Recurrence database constraints do not enforce their documented grammar (P1)

The recurrence rule CHECK only requires `FREQ=*` and length (`src/db/schema/events.ts:145-146`). The direct SQLite probe accepted a rule containing a newline and colon, despite comments claiming these are rejected.

Required fix: use an append-only migration to enforce the intended storage grammar where SQLite can do so, keep `parseRuleText` fail-closed, and align comments with actual guarantees. Add direct invalid-row tests for newline, carriage return, colon/property injection, invalid wall dates, and oversized rules.

### F-11 — Clearing or replacing a rule leaves stale exceptions (P1)

`clearRecurrence` deletes only `event_recurrence_rules` (`src/lib/recurrenceService.ts:236-255`). Exception rows reference the event, not the rule. A later rule on the same event silently inherits old cancellations.

Required fix: decide and document replacement semantics. At minimum, clear exceptions transactionally when recurrence is cleared; when a materially different rule is set, either clear exceptions or explicitly migrate only still-valid ones. Test clear → new rule and replace → matching old wall stamp.

### F-12 — Arbitrary cancellations can invalidate an entire series (P1)

`cancelOccurrence` accepts any well-shaped wall time, even for a non-recurring event or a wall that is not an occurrence. More than 100 rows then makes `listOccurrences` return `invalid` for the whole series.

Required fix: require an existing valid rule, verify the requested wall corresponds to an occurrence under that rule, and enforce the exception cap before insert in the same transaction. The 101st cancellation must be rejected without corrupting reads. Test non-series, nonexistent occurrence, duplicate, cap, and concurrent cancellation.

### F-13 — Recurrence activity can be assigned to the wrong owner (P1)

Recurrence mutations call `recordActivity` without `ownerUserId` (`src/lib/recurrenceService.ts:207,249,291,333`). It defaults to the actor, so an administrator editing another user’s series writes the activity into the administrator’s feed.

Required fix: carry `row.ownerUserId` from the authorized event into every recurrence activity call. Test administrator-on-behalf behavior and owner feed visibility.

### F-14 — Recurrence duration is computed in instant time, not wall time (P1)

`listOccurrences` passes `endMs - startMs` as wall duration (`src/lib/recurrenceService.ts:417`). That is wrong when the anchor event itself spans a DST transition: a user’s wall-clock duration and elapsed UTC duration differ.

Required fix: derive duration from the anchor’s wall start/end fields according to the ADR, including day rollover. Add spring-forward and fall-back anchor tests for timed and all-day events.

### F-15 — Occurrence keys contradict the accepted ADR (P1)

ADR-0002 defines identity as the `(startAt, endAt)` instant pair scoped to the series. `toRecord` instead emits `eventId@wallStart` (`src/lib/recurrenceService.ts:435-438`), which the ADR explicitly rejects for fall-back ambiguity.

Required fix: implement the ADR key (or formally revise the ADR with proof and migration implications). Test repeated reads, fall-back overlap, timezone change, and no collisions.

### F-16 — A read operation mutates recurrence state (P2)

`ruleOf` repairs a timezone mismatch during reads (`src/lib/recurrenceService.ts:84-108`) without updating the recurrence timestamp. GET-like operations therefore write state, and event/timezone update is not atomic with its recurrence copy.

Required fix: synchronize the copied timezone transactionally when the event timezone changes, or remove redundant storage if the schema contract can be revised. Reads must be side-effect free. Add rollback and concurrency tests.

### F-17 — RRULE serialization is not canonical for list properties (P2)

`ruleText` preserves caller order for `BYDAY`, `BYMONTH`, and `BYMONTHDAY` (`src/lib/recurrence.ts:489-494`). Semantically identical inputs can produce different stored strings.

Required fix: normalize and sort list properties in the validator/serializer and test that permutations produce byte-identical canonical rules.

## Scalability, API, and maintainability findings

### F-18 — Shared tag/activity visibility silently truncates at 200 grants (P2)

`activityView` and `sharedTagIds` materialize at most `MAX_PAGE_SIZE` grants (`src/lib/activity.ts:207`, `src/lib/tags.ts:105`). Resources after the first 200 disappear without a cursor or warning.

Required fix: express sharing with correlated `EXISTS`/joins in SQL rather than a bounded in-memory OR/id list. Add a test with more than 200 grants.

### F-19 — OpenAPI is only a route list, not the implemented contract (P2)

`src/app/api/v1/openapi.json/route.ts` lacks request/response schemas, parameters, error responses, pagination cursors, constraints, and recurrence definitions. It cannot validate client compatibility.

Required fix: document the actual Zod/service contract, including all status codes and recurrence shapes, and add a test that parses the document and checks required paths/operations/schemas.

### F-20 — Core modules are oversized and mix responsibilities (P2)

`src/lib/events.ts` is about 45 KB/1200+ lines and combines validation, authorization, persistence, querying, participants, and tags. `recurrence.ts` is about 31 KB/700+ lines and combines parsing, canonicalization, timezone resolution, and expansion.

Required fix: after behavioral repairs, split by responsibility without changing public behavior. Keep authorization at service boundaries and pure recurrence code database-free. Do not mix this refactor with schema fixes.

## Required repair packets and gates

### R1 — Truthful state + complete 2D

- Correct `PROGRESS.md`; create/update the concise root `PROJECT_STATUS.md` required by `AGENTS.md`.
- Implement the calendar agenda/form/detail UI and visible-control E2E.
- Gate: targeted UI tests, desktop/mobile Playwright, i18n parity, typecheck, lint, format, full tests, build.

### R2 — Event correctness

- Fix F-04 through F-09.
- Add an append-only constraint repair migration if schema changes are required.
- Gate: new regression tests must fail before the fixes and pass after; migration upgrade from `a30899d`; full test/build.

### R3 — Recurrence invariants

- Fix F-10 through F-17.
- Keep `src/lib/recurrence.ts` pure.
- Gate: DST anchor-duration matrix, exception lifecycle/cap tests, administrator activity ownership, canonical serialization, direct DB constraint tests.

### R4 — Complete 2F integration

- Add create/update/read/list/agenda wire integration and OpenAPI.
- Add recurrence form fields to the completed 2D UI.
- Add participant visibility and stable-key tests at service, HTTP, and visible UI levels.
- Only then mark 2F complete and commit it.

### R5 — Final review gate

Run sequentially with no dev server using `.next`:

1. `npm test`
2. `npm run test:coverage`
3. `npm run typecheck`
4. `npm run lint`
5. `npm run format:check`
6. `npm run build`
7. `npm run test:e2e`
8. `npm run prompts:check`
9. `git diff --check`

If the `.next` EPERM repeats, identify the owning process/ACL and safely resolve it; do not claim the build passed. Record exact counts and limitations. Stop for human review before 2G.

## Strengths to preserve

- Consistent server-side actor/RBAC checks and non-leaking cross-user reads.
- Strict Zod request shapes and same-origin mutation guards.
- Append-only migration discipline and upgrade testing.
- Keyset pagination and bounded query windows.
- Strong recurrence/DST test matrix and explicit ADR.
- Good TypeScript types, localized error codes, and secret redaction.

Repairs should preserve these strengths rather than replacing the architecture wholesale.

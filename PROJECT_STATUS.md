# PROJECT_STATUS

## Current objective

Deliver the local AI/asset platform described in `docs/LOCAL_AI_ROADMAP.md` on top of the approved
phase 0–2 foundation: durable asset storage, provenance-tracked metadata, search, and the later
local-AI pipeline. Current packet: **3 — background jobs, reminders and notifications** (complete,
uncommitted), with **4E — derived representations** next.

## Essential architecture decisions

- Asset identity, lifecycle, and organization live in SQLite; the bytes never do. Filesystem
  removal is a separate, explicitly authorized storage operation (4I/4J), so deleting a database row
  is never a destructive disk operation.
- Metadata is split by provenance: `asset_metadata_extracted` describes the actual file,
  `asset_metadata_provider` describes what a cloud provider reported. The two are never merged, so
  every value stays traceable to its origin. Unknown metadata stays NULL — nothing is guessed.
- Schema conventions follow the existing tables: text primary keys from `randomUUID`, ISO-8601 UTC
  timestamp strings written by the service layer (no database defaults), surrogate id plus a unique
  index for logical uniqueness.
- `asset_sources.account_id` is a plain text column, not a foreign key. The account it refers to is
  defined by the phase 5C credential store; pointing it at the legacy Better Auth `accounts` table
  now would invent a relationship that packet has not specified.
- Ownership is one column per root (`assets.owner_user_id`, `collections.owner_user_id`); child rows
  reach the owner through their parent. SQLite cannot assert that a `collection_items` row's two
  sides share an owner, so that check belongs to the phase 4F service layer.
- Migration history stays append-only: 4A is `0009_asset_metadata_schema`, 4B is
  `0010_asset_content_hash`, 4C is `0011_asset_metadata_orientation`, asset→project links are
  `0012_asset_project_links`, and phase 3 is `0013_phase3_jobs_notifications` — all additive.
- **Modules the worker imports carry no `server-only` guard.** That package is supplied by the Next
  build and does not resolve under `tsx`, so a guarded `src/lib/worker.ts` made `npm run worker` fail
  at import time. None of those modules is reachable from a client component, so the guard bought
  nothing and cost the process. Every other server module keeps it.
- Uploaded bytes are addressed by content hash, not by name: `asset_files.content_hash` plus an index
  makes "same bytes again" a second asset row sharing one blob. Dedupe therefore cannot regress when
  the path scheme changes.
- The client-supplied filename is display text only. It never reaches a filesystem path, so path
  traversal is structurally impossible rather than sanitised away.
- Storage is bounded on the write path (`MAX_ASSET_BYTES` enforced while streaming, not by
  `content-length`), and every stored blob is validated against an extension/MIME/magic-byte
  allowlist before it is accepted.
- Serving asset bytes re-resolves the stored relative path inside the asset root on every read, rather
  than trusting the write path to have produced a safe value.
- **Deliberate deviation from the 4B roadmap text.** The roadmap asks for random storage names under
  `data/uploads`; this implementation stores content-hash names under `data/assets`, sharded
  `<hh>/<ll>/<hash>.<ext>`. The security property the roadmap wants — that the stored name is never
  attacker-controlled — still holds, and a content name is what makes dedupe a property of the store
  rather than of a lookup table. Both directories are inside `data/`, which is gitignored.

## Completed stages

1. Phase 0 foundation, authentication, MFA, database, localization, and authorization.
2. Task schema/services, filtering, CRUD, transitions, recurrence, and editable grid.
3. Project persistence, access control, task assignment, statistics, and project-safe deletion.
4. Responsive Projects page with localized CRUD, membership, task assignment, and progress views.
5. Tasks/Projects integration: project column/selectors, time-zone-correct due dates, calendar-time
   preservation, and a wider desktop task grid.
6. Application-shell modernization: icon navigation with persistent desktop sidebar, RTL/LTR mobile
   drawer, top-bar account menu, and server-rendered system/light/dark themes. _(Uncommitted — see
   outstanding tasks.)_
7. **Phase 4A — asset schema and invariants** (committed as `e50d26f`).
8. **Phase 4B — safe local upload and storage** (committed as `1679b79`).
9. **Phase 4C — metadata extraction** (committed as `df8fdda`).
10. **Phase 4F — browse and serve** (implemented, uncommitted).
11. **Phase 4G — asset console UI** (implemented, uncommitted).
12. **Asset → project links** (implemented, uncommitted).
13. **Phase 3 — background jobs, reminders and notifications** (implemented, uncommitted).
14. **Due-date calendar popover — theme and dismissal** (implemented, uncommitted). The tasks-grid popover now portals onto the shell theme root so it follows the in-app theme, and Escape or an outside click closes it, matching the other date popups.

## Current implementation stage

Phase 3 is in: a durable job queue, a standalone worker process, task/event reminders, and an
in-app notification centre with an email mirror.

- `src/db/schema/jobs.ts` — `jobs`, `schedules`, `worker_locks`, `job_runs`. A job is a row, not a
  timer: queued work survives a restart, and a crashed worker's lease expires rather than stranding
  its job.
- `src/lib/jobs.ts` — enqueue with a per-type dedupe key, lease-based claim, bounded retry ladder,
  cancel-by-key, and queue stats. Transitions are validated against an explicit table, so an
  invalid state move is a programming error rather than a silent row mutation.
- `src/lib/worker.ts` — single lock (`worker_locks`) so only one worker advances the queue, plus a
  heartbeat. `runOneTick` is exported so tests drive the loop instead of sleeping.
- `scripts/worker.ts` — `npm run worker`. Runs migrations first, then polls; SIGTERM stops the loop
  _between_ jobs so a running job finishes and a queued one is simply still a row.
- `src/lib/reminders.ts` — planning is per item and per user preference: offsets are stored per
  account, reminders in the past are dropped rather than delivered late, and re-planning cancels the
  pending rows for the item instead of stacking new ones.
- `src/lib/delivery.ts` — a reminder becomes an email _and_ an inbox row. The attempt row and the
  inbox row are written in one transaction, so "was this sent?" is always answerable.
- `src/lib/notifications.ts` + `src/app/(shell)/notifications/` — the inbox: filter, page,
  mark-read, mark-all-read, delete. Every query is scoped to the reader's own id, so a hand-edited
  id cannot reach somebody else's row.
- Notifications store a **message key and parameters**, never rendered text, so the same row reads
  correctly in whichever language the reader picks.
- The vocabulary is deliberately small — `reminder_due`, `overdue_digest`, `task_assigned`. Kinds
  with no producer were removed rather than left as dead vocabulary behind a CHECK constraint.
- **Task assignment is reachable from the UI.** Both task forms carry an assignee picker backed by
  `listAssignees()`, which is deliberately narrower than `listDirectory()`: it reads only id and a
  display label, and drops deactivated accounts. Handing work to another account is gated on
  `tasks.share` rather than on the edit right that covers the rest of the form, because sharing work
  is not the same act as editing one's own row.
- `updateTask` now follows the `dueAt` convention for `assigneeId`: absent leaves the value alone,
  explicit `null` or `""` clears it. Previously an empty value was indistinguishable from "not
  supplied", so a task could be assigned but never unassigned.
- The edit form only renders the picker when the row's current assignee is among the choices. A
  `<select>` whose stored value has no matching option falls back to its first option, which is
  "Unassigned" here — rendering it anyway would turn an unrelated refusal into a silent unassign.
- **SMTP is configured through the UI, not only the environment.** `/settings/integrations` holds
  host, port, encryption, username, app password, from-address and from-name. The page and both of
  its actions are gated on `settings.integrations.edit`, which no role other than `super_admin`
  holds — `admin` may view integration state but not change it.
- The app password is encrypted at rest with the existing scoped AES-256-GCM store
  (`encryptSecret(..., "smtp.password")`) and is **write-only**: every read path, the page included,
  reports only whether one is stored. A blank password field on save means "keep the stored one",
  which is what lets an operator fix a host without re-typing a secret the page never shows again.
- The **database outranks the environment**, but only when a settings row exists, and the page states
  which source is in force. Without that line, an operator editing `.env` while a saved configuration
  exists would see a change take no effect with no way to explain it.
- The mailer's process cache is keyed on a fingerprint of the resolved configuration rather than
  filled once, so a save in the web process does not leave a long-running worker sending through the
  old server for the life of the process. Recomputing the fingerprint is one indexed read.
- The test button sends **without saving**, using the values currently in the form, because the
  question an operator actually has is "does this app password work?" — a page that could only test
  what was already stored could not answer it. Its outcome is stored in `system_meta` and read back,
  rather than passed through the URL, because a transport error is a long sentence that would
  otherwise land in the location bar, the browser history and the access log.
- `settings.integrations.edit` is in the rate-limited action set, so the test button cannot be driven
  as an open relay.
- **Reminders are configurable per item.** Tasks and events each carry an offset in minutes before
  the due time / start, chosen from the standard set or left on "Use my default", which falls back to
  the offsets stored in the account profile. `events.reminder_minutes` is new (migration `0014`);
  `tasks.reminder_minutes` already existed but had no way to be set.
- **Saving an item plans its reminder immediately**, rather than waiting for the worker's next scan.
  Planning is idempotent, so the scan re-running later changes nothing. Completing, reopening and
  deleting an item re-plan or cancel accordingly, so finished work stops generating reminders.
- `updateTask` follows the `dueAt` convention for `reminderMinutes` too: absent leaves it alone,
  explicit `null` clears the override back to the account default.
- A re-plan **cancels** the superseded reminder row rather than deleting it, so the history of what
  was planned survives; only `pending` rows can fire.
- A sidebar badge shows the unread count. It comes from `unreadCount()`, a count query on the
  `(user_id, read_at)` index, because the shell renders on every page and must not build a page of
  rows to learn one number.
- Operators (privileged roles) additionally see recent delivery failures at the bottom of the
  notification page. Those values are machine facts — an address, a subject, a driver error string —
  so they are rendered untranslated inside Hebrew text.

Verified with `tsc --noEmit`, ESLint, Prettier, `next build`, and 490 unit + integration tests
(including `tests/integration/notifications.test.ts`, 8 tests, and `tests/unit/jobsScheduler.test.ts`).
Not yet committed.

### Previously: asset → project links

An asset can now be attached to one or more projects. New table `asset_project_links`
(migration `0012`), service functions in `src/lib/projects.ts` (`linkAssetToProject`,
`unlinkAssetFromProject`, `listAssetProjects`, `listProjectAssets`), two server actions, and a
"Linked projects" section on the asset detail page.

- Many-to-many, unlike `tasks.project_id`. A task is one unit of work with one home; a file can be
  evidence for two projects, and a single column would push people toward duplicates.
- Both sides are real foreign keys with cascade, and `owner_user_id` is the _asset's_ owner,
  denormalized so "assets I linked" is one indexed lookup.
- SQLite cannot assert that two referenced rows belong to the same person, so the service checks
  both: the actor may edit the asset, and the project must be one they may see _and_ edit (owner or
  member, or `projects.edit.any`).
- Re-linking, and unlinking something never linked, are no-ops rather than errors.
- No new permission key. `assets.link_calendar` and `assets.link_task` sit in the catalog but are
  referenced nowhere, so a fourth unused `assets.link_*` would be catalog churn for nothing.
  Linking is gated on `assets.edit.own` plus the project-side membership check.
- Attaching or detaching writes an `activity_log` row (`asset` / `metadata_changed`), matching
  `assignTaskToProject`. No audit action: this is user work history, not an operator event.
- The listing shows the links in a "Projects" column, resolved by `listAssetProjectsFor` — one
  query for the whole page, grouped in the page rather than per row. The cell shows the first
  project plus a `+n` count, since an asset in several projects would otherwise let the tallest
  cell set the row height.
- `status` is editable from the asset's edit form. This reverses an earlier decision that kept it
  read-only because "the indexer decides": no indexing service exists yet, so the column could
  never move off `pending` and the rule protected a component that is not there. `kind` stays
  read-only for a different reason — it is a property of the stored bytes, read from their magic
  bytes at upload, and a form that could set it would let a PNG be described as a video.
  Validation is against `ASSET_STATUSES` from the schema, so the service rejects what the CHECK
  constraint would reject rather than letting it surface as a 500.

Underneath that, the asset console is implemented end to end: browsing, filtering, paging,
uploading, one asset's detail with inline preview, editing its descriptive fields, and deleting the
record with its bytes. Verified with `tsc --noEmit`, ESLint over the whole repo, `next build`, and
459 unit + integration tests. Not yet committed.

- `src/lib/assetConsoleQuery.ts` (new) — pure mapping from the console's GET fields to `listAssets`
  options, plus `activeFilterCount` and `consoleHref` for the pager. Unknown `kind`/`status`/`sort`
  tokens are dropped, so a hand-edited address bar can only produce "no filter", never a column name.
- `src/app/(shell)/assets/page.tsx` — replaces the phase placeholder. GET-form filters, a read-only
  grid, a link pager, and a `multipart/form-data` upload action. No client script anywhere.
- `src/app/(shell)/assets/actions.ts` (new) — `uploadAssetAction`, `updateAssetAction`,
  `deleteAssetAction`. All redirect with `?done=`/`?notice=`; a mutation that names an asset returns
  the reader to that asset's page.
- `src/app/(shell)/assets/[id]/page.tsx` and `AssetPreview.tsx` (new) — record, stored
  representations, extracted and provider metadata side by side, image/video preview from the
  download route, edit and delete forms.
- `src/lib/assets.ts` — `updateAssetDetails` (patches only submitted keys; `kind`/`status` are not
  editable by a form) and `deleteAsset` (bytes first, row second, so no window serves a row whose
  file is gone).
- `src/lib/audit.ts`, both dictionaries — `asset_updated` and `asset_deleted` plus their labels.
- `src/components/forms.tsx` — `TextField` gained an optional `placeholder`.
- `next.config.ts` — `experimental.serverActions.bodySizeLimit` raised to 25 MiB + 32 KiB. The
  framework default is 1 MB, which rejected most real photos before the upload action ran. The value
  is a number, not a string, because the config's size suffixes are decimal and `"26mb"` (26,000,000)
  would still sit below the 25 MiB ceiling (26,214,400).
- `src/lib/actionError.ts`, both dictionaries — five new notice codes for upload rejections
  (`asset_unsupported_format`, `asset_too_large`, `asset_empty`, `asset_corrupt`, `asset_missing`).
  All of them were `invalid_input`, which reads as "the form is wrong" and gives the reader no way to
  tell a format that is not accepted from a file that arrived truncated or over the ceiling.
  `src/lib/assets.ts` maps each store rejection to its own code, and `assets/actions.ts` logs the
  machine code of _every_ rejection, not only unexpected ones.

Earlier stage, phase 4F (browse + serve), is implemented and verified — `tsc --noEmit`, ESLint, and 72
unit/integration tests pass. Not yet committed.

- `src/lib/byteRange.ts` (new) — `parseByteRange` reads a `Range` header against a known total. It
  supports open, closed, and suffix forms, clamps an end past the file, treats a range starting past the
  end as unsatisfiable (416), and falls back to the whole entity for anything malformed. Multi-range is
  deliberately not honoured: it is rare, and it is the shape an amplification attack uses.
  `contentRangeFor` renders the inclusive `bytes start-end/total` header.
- `src/lib/assets.ts` — `assetDetailFor` returns one owned asset with its file records, and keeps
  `extracted` and `providers` metadata side by side rather than merging them: extracted values were read
  from the caller's own bytes, provider values are a claim about somebody else's copy. "Not found" and
  "not yours" both answer `null`, since the caller can act on neither.
- `src/lib/assets.ts` — `assetVariantFor` locates a derived representation (`thumbnail`, `preview`,
  `video_preview`). The original is not a variant kind, so there is no second way to reach the stored
  path through this route. A variant that has not been generated yet returns `null` — an ordinary state,
  since 4E produces thumbnails asynchronously.
- `GET /api/v1/assets/[id]/file` now honours `Range` and returns `206` with `Content-Range`, or `416`
  with `bytes */total`. Both routes advertise `Accept-Ranges: bytes`. The `no-store` cache header stays:
  these are per-user bytes.
- `GET /api/v1/assets/[id]/variant/[kind]` (new) — serves derived bytes, narrowing the path segment
  through the exported kind list so the original cannot be requested here.

Phase 4C is implemented, verified, and committed as `df8fdda`.

- `src/lib/assetMetadata.ts` (new) — `extractImageMetadata` reads a stored blob through a read stream
  and returns only what the decoder actually reported: format, MIME type, byte size, dimensions,
  duration, EXIF orientation, capture date, plus an `extractor` tag and the wall-clock time of the read.
  Anything the file does not carry stays `null`. Orientation is accepted only in the 1–8 range a JPEG
  can hold, and a capture date is normalised to `YYYY-MM-DDTHH:mm:ss` with **no** `Z`: EXIF gives a
  wall-clock time with no zone, and stamping UTC on it would misstate when the photo was taken.
- Extraction is best-effort by design. A decode failure is logged at `warn` and returns `undefined`,
  so an unreadable description never fails an upload that already stored its bytes.
- `src/lib/assets.ts` — `uploadAsset` now writes the extracted row in the same transaction as the
  asset, source, and file rows. `asset_metadata_provider` is untouched: extracted facts and provider
  claims stay in separate tables so every value keeps its provenance.
- `drizzle/0011_asset_metadata_orientation.sql` (new) — rebuilds `asset_metadata_extracted` to add
  `orientation` (checked 1–8). `duration_ms` and `captured_at` already existed from 4A.

Phase 4B is implemented, verified, and committed as `1679b79`. Three layers were added:

- `src/lib/assetMedia.ts` — the media allowlist. `inspectMedia` decides format from the magic bytes of
  a 32-byte head window and a 16-byte tail, so a client-supplied MIME type or extension cannot admit
  an unsupported or truncated file. Rejects are `empty`, `too_large`, `unsupported`, `corrupt`.
- `src/lib/assetStorage.ts` — the blob store. `storeUpload` consumes a `ReadableStream`, enforces the
  25 MiB ceiling while writing, hashes with SHA-256, names the file from the hash (never from client
  input), and reuses an existing blob when the hash already exists. `resolveStoredPath` re-checks that
  a relative path stays inside the asset root. Partial files are removed when a write is rejected.
- `src/lib/assets.ts` — the service. Owns the actor check, display-name normalisation (separators and
  control characters stripped, bounded to the schema's own 300-char check), the asset/source/file rows,
  audit records, and rollback of the stored blob when the database insert fails. Two uploads of
  identical bytes are two logical assets sharing one blob.

Two HTTP routes expose this: `POST /api/v1/assets` (multipart `file`, rate limited separately from
auth because a photo import is a different request shape than a password attempt) and
`GET /api/v1/assets/[id]/file` (streams bytes, owner-checked, `private, no-store`).

Migration `0010_asset_content_hash` adds the nullable `content_hash` column and its index; existing
rows are deliberately not backfilled.

Phase 4A is implemented and committed. Seven tables were added in `0009_asset_metadata_schema`:
`assets`, `asset_sources`, `asset_files`, `asset_metadata_extracted`, `asset_metadata_provider`,
`collections`, `collection_items`.

Invariants enforced in the schema and covered by tests:

- one `original` file per asset, and one row per derived file kind;
- one extracted-metadata row per asset, one provider-metadata row per source;
- a provider source may not carry a remote id without the account that owns it;
- a provider item cannot be attached to two assets (partial unique index over remote ids only, so
  unrelated local uploads are unaffected);
- collection names are unique per owner but may repeat across owners;
- deleting an asset cascades to its sources, files, and metadata; deleting a collection removes only
  memberships and never the assets.

Not enforced by the schema and deferred to later packets: cross-table owner agreement (4F), index
lifecycle transitions, metadata extraction, and filesystem byte removal (4I/4J).

## Files materially changed in this stage

- `src/db/schema/assets.ts` (new)
- `src/db/schema/index.ts`
- `drizzle/0009_asset_metadata_schema.sql` (new)
- `drizzle/meta/0009_snapshot.json` (new)
- `drizzle/meta/_journal.json`
- `tests/integration/assetSchema.test.ts` (new)
- `tests/integration/authSpike.test.ts` — expected table list extended
- `tests/integration/migrationUpgrade.test.ts` — migration count 9 → 10, asset tables asserted
- `PROJECT_STATUS.md`

Phase 4C:

- `src/lib/assetMetadata.ts` (new)
- `src/lib/assets.ts` — extraction wired into the upload transaction
- `src/db/schema/assets.ts` — `orientation` column and its 1–8 check
- `drizzle/0011_asset_metadata_orientation.sql`, `drizzle/meta/0011_snapshot.json` (new)
- `drizzle/meta/_journal.json`
- `tests/unit/assetMetadata.test.ts` (new)
- `tests/integration/assetUpload.test.ts` — extraction assertions
- `tests/integration/migrationUpgrade.test.ts` — migration count 11 → 12

Phase 4B (committed as `1679b79`):

- `src/lib/assetMedia.ts` (new)
- `src/lib/assetStorage.ts` (new)
- `src/lib/assets.ts` (new)
- `src/app/api/v1/assets/route.ts` (new)
- `src/app/api/v1/assets/[id]/file/route.ts` (new)
- `src/db/schema/assets.ts` — `content_hash` column and index
- `drizzle/0010_asset_content_hash.sql` (new)
- `drizzle/meta/0010_snapshot.json` (new)
- `drizzle/meta/_journal.json`
- `tests/unit/assetMedia.test.ts` (new)
- `tests/integration/assetUpload.test.ts` (new)
- `tests/integration/migrationUpgrade.test.ts` — migration count 10 → 11, new column and index asserted
- `src/lib/audit.ts`, `src/i18n/dictionaries/en.ts`, `src/i18n/dictionaries/he.ts` — one line each:
  the `asset_uploaded` action and its two labels. The action type is a union, so a new action cannot
  compile without a label in every dictionary; these belong to 4B even though the surrounding shell
  work is not committed.

## Validation

Phase 4A:

- `npm test` — 35 files / 343 tests passed (includes the 14 new asset schema tests).
- `npm run build` — passed.
- Migration state verified against `data/app.db`: it held migrations 0000–0008 with no asset tables,
  so `0009` applies cleanly.

Phase 4C:

- `npm run typecheck`, `npm run lint` — passed.
- `npm test` — 38 files / 399 tests passed (adds 21 extraction tests: 14 unit, 7 integration).
- `npx drizzle-kit generate` reports no schema changes, so the committed snapshot matches the schema.
- `data/app.db` still records 11 migrations, so `0011` is pending and applies at next startup;
  `migrationUpgrade.test.ts` proves that path against a Phase 0 baseline.

Phase 4B:

- `npm run typecheck` — passed.
- `npm run lint` — passed.
- `npm run format:check` — passed.
- `npm test` — 37 files / 377 tests passed (adds 34 upload/allowlist tests).
- `data/app.db` still records 9 migrations, so `0010` is pending and applies at next startup;
  `migrationUpgrade.test.ts` proves that path against a Phase 0 baseline.

## Outstanding tasks and known issues

- **Every date-and-time input is 24-hour, and `<input type="datetime-local">` is gone.**
  That control has no attribute for its clock format — only `value`, `min`, `max` and `step` — so
  it was drawn in whatever system the browser's language settings imply, and "14:00" typed as
  "2:00" was a two-hour error nothing here could see. `src/components/DateTimeField.tsx` replaces
  it with one `DD/MM/YYYY HH:mm` text stamp — a shape no locale reorders, that no clock converts,
  and that `wallTextToIsoShape` parses straight back — plus a single popup: a month grid and a
  24-hour time row whose hour (00–23) and minute (00–59) are dropdowns, not typing. The stamp is
  server-rendered with its value, so the form still submits without JavaScript. The task **grid**
  keeps one compact field instead — a popup does not fit a 62-pixel cell — reading
  `DD/MM/YYYY HH:mm`; its 📅 popover carries the same hour/minute dropdowns, and the reminder
  column is now the choices dropdown the edit form offers, so due and reminder are picked in
  the row like every other cell. The grid's popover portals to `document.body` and hangs fixed
  under its button: AG Grid clips everything that leaves a cell, so rendered inside the grid it
  was cut off — and unclickable — below the row's bottom edge. It also re-measures its button on
  every scroll or resize and follows it: AG Grid scrolls the focused cell into view right after
  the calendar click, which would otherwise yank the popover away mid-interaction.
- **Two traps found while building the picker.** `new Date("2026-12-14T09:00")` reads a
  `datetime-local` string as the _server's_ local time, so a pre-filled form would have come back
  shifted by the server's offset from the reader's; `wallParts` now reads such a string field by
  field, anchored so a real ISO instant is still converted. And JavaScript reads **31 February as
  3 March** rather than failing, which a typed stamp makes reachable — impossible dates are now
  rejected outright.
- **Date and time are rendered by one module.** `src/lib/dateFormat.ts` replaced eight divergent
  private copies of `formatInstant`; some printed the year and some did not, and the calendar page
  and the reminder emails passed no timezone at all, so both showed the _server's_ clock.
- **A past start is refused at the form, not the service.**
- **Reminders now have three states, and the mute is a column of its own.**
  `events.reminder_disabled` and `tasks.reminder_disabled` (migration `0015`) hold "never
  remind me about this one". It could not live in `reminder_minutes`: NULL there already
  means "follow my profile" and 0 is a real answer ("at the time"), so no number could
  mean "none" — and the CHECK constraint bounds that column at 0 anyway. The dictionary key
  `noReminder` actually meant "Use my default"; it is now `neverRemind` plus
  `useDefaultReminders`, because the old key promised silence the option did not deliver.
  A new item starts on "No reminder", and both lists show the state in force.
- **Muting an event used to leave its reminders firing.** `planEventHorizon` returned early
  on an empty offset list without cancelling, so the rows an earlier pass had stored stayed
  pending — the one thing the flag exists to prevent. Caught by a test, not by reading.
- **`STANDARD_OFFSETS` must not live in a DB-backed module.** It sat in `@/lib/reminders`,
  and once a client component imported the option list it dragged `better-sqlite3` into the
  browser bundle: `next build` failed with "Can't resolve 'fs'". The constant now lives in
  the client-safe `@/lib/reminderOptions` and `@/lib/reminders` re-exports it. Any pure
  constant shared with a client component belongs in a module with no DB import.
- **A past start is refused at the form, not the service.** `createEventAction` rejects one with a
  `start_in_past` notice, because `planRowsFor` skips a reminder whose fire time has passed and the
  event would otherwise save, look scheduled and email nobody. The first attempt put this guard in
  `createEvent` and broke 14 existing tests: the service also records events that already happened,
  and the suite relies on past-dated fixtures. Editing is deliberately still permissive.
- **Task creation with a past due date is still allowed.** A task differs from an event here: an
  overdue task still produces a digest, so a past due date is not a dead end the way a past event
  start is. Not changed.
- **The event create form has no reminder field.** `reminderMinutes` appears once in
  `calendar/page.tsx`, inside the _edit_ form; `CalendarClient`'s create form has no such input at
  all, so a new event always falls back to the profile defaults.
- **Action failures were invisible, and this is now only half fixed.** `run()` in the calendar and
  tasks actions caught only `ActionError`, but the service layer throws `ProductivityError` — a plain
  `Error` carrying a `reason`. Every rejected input escaped into a generic handler, so a stale edit,
  a name clash or a bad reminder offset all reached the reader as "the action failed" with the reason
  **and its stack discarded**; the dev log recorded nothing at all. Both actions now map a
  `ProductivityError` to a notice and log anything unexpected with its stack. Still outstanding:
  other action modules (`settings`, `projects`, `account`) have the same catch-only-`ActionError`
  shape and were not changed in this pass.
- **The report that prompted this is not yet root-caused.** Creating an event returned "the action
  failed" and no row was inserted, so the throw was before the insert. Ruled out by measurement:
  `planForUser` against the live database, `localToIso` across DST boundaries in five zones, and the
  `createEventBody` schema. The next attempt logs the stack, which is what identifies it.
- `NOTICES` declares `event_created`, `event_updated` and `event_deleted`, which no action emits and
  no dictionary translates. Harmless — `Feedback` falls back to generic copy — but they are dead
  vocabulary and were left alone rather than removed as part of an unrelated fix.
- **The worker is not started by anything.** Reminders only fire while `npm run worker` runs. A
  development install that forgets the process silently accumulates pending reminders.
- Email delivery has no configured SMTP transport in development, so `deliverReminder` records a
  `skipped` attempt with `NO_EMAIL_ON_FILE` or a connection error. The inbox row is still written, so
  the feature is observable without a mail server — but no real mail has been sent end to end.
- The overdue digest groups by owner and is enqueued per user; there is no suppression when a user
  has the same task overdue twice in a row beyond the dedupe key.
- Notification rows are never purged. An inbox that is only appended to grows without bound; a
  retention window belongs with whichever packet adds read-state syncing.
- **No test mail has actually been delivered.** Everything around the transport is verified — the
  settings round-trip, the encryption, the cache invalidation and that Nodemailer is genuinely
  constructed — but sending requires a real app password, which is the operator's to enter.
- Clearing the stored configuration has no button. It is a `clearSmtpSettings()` call; until there is
  one, falling back to the environment means deleting the two `system_meta` rows by hand.
- The settings page duplicates its fields across two forms so the test button can post them without
  saving. A browser submits one form at a time, so the identical field names cannot collide, but the
  two copies have to be edited together.
- **`cancelReminders` was fixed, not just used.** Its docstring said a missing occurrence key
  cancelled the whole item while the implementation filtered on `occurrence_key is null`. Event
  reminders always carry a key, so the old behaviour cancelled nothing and a deleted event's
  reminders would have stayed pending forever. The implementation now matches the docstring.
- **drizzle-kit generated broken SQL for `0014`.** Adding a column by table rebuild emitted an
  `INSERT … SELECT` that read the new column from the _old_ table and failed with "no such column".
  The migration is hand-corrected and commented; any future column addition on SQLite needs the same
  check.
- The calendar page casts its dictionary to `Record<string, unknown>`, so the reminder label uses
  the file's existing defensive `typeof … === "string"` pattern rather than a typed access.
- The task **grid** has no assignee column, so the assignment is only visible by opening a row's edit
  form. Adding one means a new AG Grid column definition, cell renderer and two dictionary labels.
- Assigning a task notifies the assignee, but nothing marks that notification as "seen by the
  assignee" — read state stays entirely per reader.
- The sidebar badge is server-rendered per navigation, so it is correct on load and after any
  navigation but does not update while a page stays open.
- `npm run test:e2e` reports 8 failures (auth MFA ×3, calendar, eventsApi, phase0 sidebar,
  tasksGridEditing). **These are pre-existing and unrelated to 4A**: re-running
  `tests/e2e/auth.spec.ts` and `phase0.spec.ts` with the entire 4A change set stashed reproduces the
  same 3 auth failures. They come from the uncommitted shell/i18n work below.
- Uncommitted work in the tree from the shell/modernization task: `Shell.tsx`, `SidebarNav.tsx`,
  `NavIcon.tsx`, `globals.css`, `(shell)/layout.tsx`, `(shell)/actions.ts`, `settings/*`,
  `LanguageDropdown.tsx`, `roadmap.ts`, `tests/e2e/i18n.spec.ts`, `tests/e2e/phase0.spec.ts`. The
  failing e2e specs expect the old role-selector markup and post-MFA redirect behaviour.
- `TabLinks` in `src/components/forms.tsx` still reads `pathname` from the server and keeps the same
  stale-highlight behaviour after a soft navigation.
- Production startup still requires the documented `SESSION_SECRET` and `APP_ENCRYPTION_KEY`.
- The asset console has no e2e coverage. It is exercised through the service layer
  (`tests/integration/assetBrowse.test.ts`, 28 tests) and by a successful `next build`; nothing drives
  a real upload through the browser yet.
- The detail page previews the **original** bytes, because phase 4E has not generated thumbnails.
  A full-size image is therefore decoded in the browser; the variant route exists but has no rows to
  serve yet.
- `deleteAsset` removes the file before the row. If the delete then fails, the asset is a row whose
  bytes are gone and the detail page shows `preview.missing`. That direction was chosen deliberately:
  the other order leaves a downloadable row pointing at nothing.
- Deleting an asset does not touch the provider. A OneDrive-sourced asset loses its local record while
  the remote item stays, which is what the schema comment intends but is worth stating.
- Uploads are single-file. Multi-select upload, drag-and-drop and any progress indication need a
  client component, which this console deliberately does not have.
- The Server Action body limit is global: every mutation in the app now accepts up to ~25 MiB, not
  just uploads. If that becomes a concern, the upload form is the one that should move to a route
  handler with a streaming body, and the limit can go back to the default.
- An over-limit file is still buffered by `formData()` before the store rejects it, so the 25 MiB
  ceiling costs memory even on the path that refuses the upload.
- Extraction reads the bytes it just stored, so a large upload decodes twice. Acceptable for 4C; a
  thumbnail/derived-render packet is the natural place to avoid the second pass.
- No EXIF beyond orientation and capture date is kept. Maker notes, lens, GPS, and colour profile are
  not extracted: GPS in particular is personal data that needs its own decision before it is stored.
- Orientation is recorded but nothing _applies_ it yet. The 4B download route serves stored bytes as-is,
  so a rotated JPEG still looks rotated to a viewer that ignores EXIF. Baking orientation in (or
  stripping it after applying) belongs with the preview/render work.
- The Activity page's audit-action labels are typed as a closed record, so any future audit action
  must add a label to both dictionaries before it compiles. `1679b79` does this; a packet that adds
  an action without the labels will fail `npm run typecheck`, not silently render a missing key.
- Content hashing dedupes identical bytes only. Near-duplicates (re-encoded, resized, cropped) are
  distinct, and the perceptual hashing the roadmap defers to a later packet has not been started.
- The authoritative 25 MiB ceiling is in the store's write path, but the route hands `request.formData()`
  a complete body first, so an over-limit upload is buffered before it is rejected. The `content-length`
  check is a courtesy, not the limit. A true end-to-end streaming upload path is not implemented.

Verified live, not only in tests: `npm run db:migrate` applies cleanly to an existing development
database (14 migrations, the one existing asset→project link preserved), and `npm run worker` starts,
claims a queued `reminder.deliver`, runs its handler, and marks the job `succeeded` with one
`job_runs` row. The smoke job was removed afterwards so the development database is left clean.

## Next concrete implementation step

Commit the phase 3 work, then run 3I (job and delivery administration) and 3J (the restart-durability
gate). Nothing in the app schedules the queue by itself — the worker is a separate process by design,
so a development install has to start `npm run worker` for reminders to fire.

Phase 4E — derived representations (thumbnail, preview, video preview). The console and the variant
route both exist and both are inert until rows land in `asset_files` with a derived `kind`: the detail
page would then point `<img>` at `/api/v1/assets/[id]/variant/thumbnail` instead of decoding the
original, and `assetVariantFor` stops returning null. Generating them is also the natural place to
stop the double decode the upload path does today.

Also still open: an e2e spec that uploads, browses and downloads a real file. The HTTP routes are
covered through the service layer, so nothing exercises the `206`/`416` responses, the auth guard and
`resolveApiUser` together.

Older note, still accurate: Phase 4D — video metadata capability — must detect `ffprobe`, extract
duration/resolution for supported fixtures, and store an explicit `unavailable` when the executable is
absent or the probe fails. Never transcode.

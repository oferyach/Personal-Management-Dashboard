# PROJECT_STATUS

## Current objective

Deliver the local AI/asset platform described in `docs/LOCAL_AI_ROADMAP.md` on top of the approved
phase 0–2 foundation: durable asset storage, provenance-tracked metadata, search, and the later
local-AI pipeline. Current packet: **4C — metadata extraction**.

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
  `0010_asset_content_hash`, and 4C is `0011_asset_metadata_orientation`, all additive.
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

## Current implementation stage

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
- Phase 4B has no UI: nothing lists or previews assets yet, so the two routes are reachable only by
  API client. `assets.owner_user_id` is checked on download but there is no listing endpoint.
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

## Next concrete implementation step

Phase 4D — video metadata capability: detect `ffprobe`, extract duration/resolution for supported
fixtures, and store an explicit `unavailable` when the executable is absent or the probe fails. Never
transcode. The two HTTP routes still have no route-level test; they are covered through the service, so
an e2e upload/download spec is the other candidate if it lands first.

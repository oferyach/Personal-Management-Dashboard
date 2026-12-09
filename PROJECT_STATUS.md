# PROJECT_STATUS

## Current objective

Deliver the local AI/asset platform described in `docs/LOCAL_AI_ROADMAP.md` on top of the approved
phase 0–2 foundation: durable asset storage, provenance-tracked metadata, search, and the later
local-AI pipeline. Current packet: **4A — asset schema and invariants**.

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
- Migration history stays append-only: 4A is `0009_asset_metadata_schema`, a pure create migration.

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

## Current implementation stage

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

Not enforced by the schema and deferred to later packets: cross-table owner agreement (4F),
dedupe-by-content (4B), index lifecycle transitions, and filesystem byte removal (4I/4J).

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

## Validation

- `npm run typecheck` — passed.
- `npm run lint` — passed.
- `npm run format:check` — passed.
- `npm test` — 35 files / 343 tests passed (includes the 14 new asset schema tests).
- `npm run build` — passed.
- Migration state verified against `data/app.db`: it held migrations 0000–0008 with no asset tables,
  so `0009` applies cleanly.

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

## Next concrete implementation step

Phase 4B — content dedupe: perceptual/content hashing on ingest with the uniqueness rules and tests
the roadmap specifies, reusing `asset_sources` for provider-side identity.

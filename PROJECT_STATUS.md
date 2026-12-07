# PROJECT_STATUS

## Current objective

Deliver the bilingual Hebrew/English Personal Management Dashboard on Next.js 16. The current
stage connects Tasks and Projects in the editable task workflow and improves task-grid date and
desktop layout usability.

## Essential architecture decisions

- Project writes use Server Actions; authorization and validation remain in `src/lib/projects.ts`.
- Project task statistics are calculated from the current task records, not duplicated in project
  storage. Manual progress remains stored when computed progress is selected.
- The Projects page is a Server Component. Search/filter state and the selected project are encoded
  in the URL, so the page works without client-side state or JavaScript-only controls.
- Date/time inputs use `datetime-local`; conversion to and from UTC uses the signed-in user's saved
  time zone.
- User and task selectors display names/titles while submitting stable IDs. Destructive deletion
  requires a separate confirmation state.
- Shared form fields use uncontrolled defaults so React 19 does not render editable inputs as
  read-only.
- Task create/edit/inline-save forms submit a project ID to the existing authorized project
  assignment service; the UI only displays project names.
- Stored UTC task deadlines are converted to the signed-in user's wall time before populating
  `datetime-local`, then converted back to UTC by the Server Action.

## Completed stages

1. Phase 0 foundation, authentication, MFA, database, shell, localization, and authorization.
2. Task schema/services, filtering, CRUD, transitions, recurrence behavior, and editable grid.
3. Project persistence and service layer: CRUD, optimistic version checks, owner/member access,
   task assignment, statistics, and project-safe deletion.
4. Projects page implementation and usability pass:
   - search-first filters, advanced status/sort controls, project cards, pagination, and empty/error
     states;
   - focused project detail with progress, task counts, overdue count, dates, and next deadline;
   - on-demand create/edit forms with bounded progress and time-zone-correct date values;
   - named member and task selectors, inline remove/detach controls, and the owner shown clearly;
   - explicit delete confirmation and a visible block when tasks remain attached;
   - persistent action success/error feedback that keeps the selected project open;
   - complete English/Hebrew copy, RTL rendering, localized statuses, and responsive styling.
5. Public task records now expose `projectId`, allowing the UI to distinguish unassigned tasks
   without direct database access.
6. Task/Project integration and task-list usability:
   - Project column with named selectors in the editable grid;
   - project selection in task create and edit forms;
   - timezone-correct due values and localized due tooltips;
   - repaired calendar-day selection that preserves a valid `HH:mm` value;
   - explicit deadline clearing through task updates;
   - Tasks-only desktop content width increased from 72rem to 96rem.

## Current implementation stage

Task/Project integration is implemented and verified on the authenticated port-4000 server. The
live task grid shows a Project column with “No project” and accessible project names; create and edit
forms expose the same selector. A stored `16:07Z` deadline correctly renders as `18:07` in the saved
Asia/Jerusalem timezone. The calendar popover preserves the time and produces a valid single-`T`
value. The desktop grid grew from 1,070px to 1,454px with no grid overflow at the checked viewport.

## Files materially changed in this stage

- `src/app/(shell)/tasks/page.tsx`
- `src/app/(shell)/tasks/gridTable.tsx`
- `src/app/(shell)/tasks/actions.ts`
- `src/components/Shell.tsx`
- `src/lib/tasks.ts`
- `src/i18n/dictionaries/en.ts`
- `src/i18n/dictionaries/he.ts`
- `tests/integration/tasksListFilters.test.ts`
- `tests/e2e/tasksGridEditing.spec.ts`
- `PROJECT_STATUS.md`

## Validation

- `npx tsc --noEmit` — passed.
- Repository-wide TypeScript, ESLint, and Prettier checks — passed.
- `npx vitest run` — 34 files / 329 tests passed.
- Authenticated desktop browser check on `http://127.0.0.1:4000/tasks` — passed; Project column,
  selectors, timezone conversion, calendar picker, and 96rem route width verified.

## Outstanding tasks and known issues

- A project-specific Playwright workflow is still needed for browser-level mutation coverage in an
  isolated database: create → edit → add/remove a second user → attach/detach a disposable task →
  delete. The service layer already covers these mutations; live destructive testing was not run
  against the user's real data.
- A fresh production build was not run while the active port-4000 server and previously documented
  `.next/standalone` SQLite locks remain in use. Do not stop those processes without authorization.
- Existing non-project E2E failures remain in the calendar and obsolete Phase 0 sidebar specs.
- The updated Tasks Playwright spec was extended for the project control and due-date picker but was
  not run because the production E2E harness depends on the locked standalone build.
- The worktree contains substantial local-AI changes and temporary debug artifacts unrelated to
  this stage. They were preserved and require separate review before any broad commit.

## Next concrete implementation step

Clear the known standalone-build locks with user authorization, run a clean production build, then
run the updated Tasks spec and the complete E2E suite.

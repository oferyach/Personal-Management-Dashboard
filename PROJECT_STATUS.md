# Project Status

## Objective

Build the Personal Management Dashboard incrementally from the approved Phase 1 baseline, using the packet plan in `docs/LOCAL_AI_ROADMAP.md`.

## Architecture decisions

- Next.js 16, TypeScript, Drizzle, SQLite, Better Auth, server-side RBAC.
- Hebrew-first RTL with complete English support.
- UTC storage with IANA timezone handling at presentation/recurrence boundaries.
- Append-only migrations; actor/ownership predicates belong in service/database queries.

## Completed stages

- Phases 0 and 1 are approved.
- Packets 2A–2C are implemented but require the corrections identified by review.
- Packet 2D (calendar UI) is now implemented: agenda/list page, create/edit forms, delete confirmation, empty/loading/error states, keyboard labels, localized enum labels, LTR date/time islands, mobile layout, and confirmation before delete.
- Calendar UI redesigned: month/week/day views with visual grid, click-to-add events, colored event blocks, and quick-add modal. Client component (`CalendarClient.tsx`) handles interactivity; server actions unchanged.
- Calendar holidays: configurable holiday categories (Israeli + general) with per-category color display on calendar days. Settings button in header toggles category visibility.
- Packet 2E has a substantial pure recurrence engine and ADR but also requires corrections.

## Current stage

Independent review of packets 2A–2F completed. Packet 2D UI is now implemented. Packet 2F is uncommitted and incomplete and must not be marked complete.

**Current task**: Navigation redesign - hamburger toggle (visible everywhere, always 3 lines), icon-only sidebar on desktop, click to expand (no hover), left border accent for selected item, app name removed from sidebar, checkbox hidden.

## Current-task documentation

- `docs/PHASE_2A_2F_CODE_REVIEW.md`
- `PROJECT_STATUS.md`

## Outstanding work / known issues

- Resolve all P0/P1 findings in `docs/PHASE_2A_2F_CODE_REVIEW.md` before 2G.
- Add visible-control E2E tests for the calendar (create → view → edit → duplicate → delete on desktop and mobile, including Hebrew RTL and English switching).
- Complete 2F API, agenda, form, exception, and recurrence integration.
- Correct inaccurate 2F content in `PROGRESS.md`; its current formatting check fails.
- Production build is currently unverified because `.next` creation failed with `EPERM`.
- **Fixed**: Hebrew holidays now use the `hebcal` library for dynamic computation (supports any year, no hardcoded limits). Holidays are pre-computed server-side (2025–2076) and passed to the client — fixing the browser compatibility issue. All Israeli/Jewish holidays (Hanukkah, Passover, Rosh Hashanah, etc.) display correctly for all future years.
- **Fixed**: Week/day view click-to-create now uses the clicked hour as the default start time (removed duplicate hidden inputs that were overriding datetime-local inputs).

## Next concrete step

Add visible-control E2E tests for the redesigned calendar (month/week/day views, click-to-add, event display), then stop at its gate before R2.

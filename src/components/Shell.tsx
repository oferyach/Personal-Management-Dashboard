import Link from "next/link";

import type { Dictionary } from "@/i18n/dictionaries/types";
import type { Locale } from "@/i18n/locales";
import { LanguageDropdown } from "@/i18n/LanguageDropdown";
import { signOutAction } from "@/app/(shell)/actions";
import type { RoleKey } from "@/db/schema/identity";
import { isDestinationActive, NAV_DESTINATIONS, type NavKey } from "@/lib/roadmap";
import type { AuthenticatedUser } from "@/lib/sessions";

// Icon mapping for navigation items
const NAV_ICONS: Record<NavKey, string> = {
  dashboard: "🏠",
  calendar: "📅",
  tasks: "✅",
  projects: "📁",
  assets: "📎",
  onedrive: "☁️",
  notifications: "🔔",
  activity: "📊",
  usersRoles: "👥",
  settings: "⚙️",
  profile: "👤",
};

/**
 * The Phase 1 app shell (work item 1.8).
 *
 * No client JavaScript is needed to open the menu, collapse the sidebar or sign
 * out: the toggles are checkboxes and sign-out is a form POST to a server action.
 * That keeps the shell usable with scripts disabled, which later phases rely on too.
 */
export interface ShellProps {
  user: AuthenticatedUser;
  /** Rendered as a blocking banner; `authorize()` already refuses everything in these states. */
  securityState: "ok" | "mfa_required" | "banned";
  pathname: string;
  allowed: Partial<Record<NavKey, boolean>>;
  dict: Dictionary;
  locale: Locale;
  children: React.ReactNode;
}

function roleLabel(dict: Dictionary, role: RoleKey): string {
  const labels: Record<string, string> = dict.roles;
  return labels[role] ?? role;
}

export function Shell({
  user,
  securityState,
  pathname,
  allowed,
  dict,
  locale,
  children,
}: ShellProps) {
  const s = dict.shell;
  const items = NAV_DESTINATIONS.filter(
    (dest) => dest.permission === null || allowed[dest.key] !== false,
  );

  return (
    <>
      <a
        href="#main"
        className="skip-link bg-card border-border rounded-(--radius-card) border px-3 py-2 text-sm"
      >
        {s.skipToContent}
      </a>

      {/* Hamburger toggle — visible on all screen sizes */}
      <label className="pmd-nav-toggle border-border bg-card cursor-pointer rounded-(--radius-card) border px-3 py-2 text-sm">
        <input
          type="checkbox"
          id="pmd-nav-toggle"
          className="pmd-toggle-input"
          aria-label={s.openMenu}
        />
        <span className="pmd-hamburger" aria-hidden="true">
          <span></span>
          <span></span>
          <span></span>
        </span>
      </label>

      <div className="pmd-shell">
        <aside
          id="pmd-sidebar"
          className="pmd-nav border-border bg-card flex flex-col gap-4 border-e p-4"
        >
          <nav aria-label={dict.nav.heading}>
            <ul className="flex flex-col gap-1">
              {items.map((dest) => {
                const active = isDestinationActive(dest, pathname);
                const icon = NAV_ICONS[dest.key] ?? "📌";
                return (
                  <li key={dest.key}>
                    <Link
                      href={dest.path}
                      aria-current={active ? "page" : undefined}
                      className={`pmd-nav-item flex items-center gap-3 rounded-(--radius-card) px-3 py-2 text-sm ${
                        active
                          ? "pmd-nav-active text-accent font-semibold"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                      title={dict.nav[dest.key] as string}
                    >
                      <span className="text-lg">{icon}</span>
                      <span className="pmd-nav-label whitespace-nowrap">{dict.nav[dest.key]}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className="pmd-sidebar-footer border-border mt-auto border-t pt-3 text-sm">
            <p className="text-muted-foreground text-xs">{s.signedInAs}</p>
            <p className="text-foreground pmd-account-name font-medium">
              {user.name ?? user.email}
            </p>
            <p className="text-muted-foreground">
              {s.role}: <span data-value={user.role}>{roleLabel(dict, user.role)}</span>
            </p>
            <p className="mt-1">
              {user.twoFactorEnabled ? (
                <span className="text-success">{s.mfaOn}</span>
              ) : (
                <span className="text-warning">{s.mfaOff}</span>
              )}
            </p>
            <form action={signOutAction} className="mt-3">
              <button
                type="submit"
                className="border-border hover:bg-muted rounded-(--radius-card) border px-3 py-2 text-sm"
              >
                {dict.auth.signOut}
              </button>
            </form>
          </div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <header className="border-border bg-card flex items-center justify-between border-b px-5 py-3">
            <p className="text-muted-foreground text-sm">{dict.app.name}</p>
            <div className="flex items-center gap-3">
              <p className="text-muted-foreground text-sm" dir="ltr">
                {user.email}
              </p>
              <LanguageDropdown locale={locale} nextPath={pathname} />
            </div>
          </header>

          {securityState !== "ok" ? (
            <section
              className="border-warning/40 bg-warning/10 border-b px-5 py-4"
              role="alert"
              aria-live="polite"
            >
              <h2 className="text-warning text-sm font-semibold">
                {securityState === "mfa_required" ? s.mfaRequiredTitle : s.bannedTitle}
              </h2>
              <p className="text-muted-foreground mt-1 text-sm">
                {securityState === "mfa_required" ? s.mfaRequiredBody : s.bannedBody}
              </p>
              {securityState === "mfa_required" ? (
                <Link
                  className="text-accent mt-2 inline-block text-sm underline underline-offset-4"
                  href="/settings/security?reason=mfa"
                >
                  {s.fixIt}
                </Link>
              ) : null}
            </section>
          ) : user.mustChangePassword ? (
            <section className="border-warning/40 bg-warning/10 border-b px-5 py-4" role="alert">
              <h2 className="text-warning text-sm font-semibold">{s.mustChangePasswordTitle}</h2>
              <p className="text-muted-foreground mt-1 text-sm">{s.mustChangePasswordBody}</p>
              <Link
                className="text-accent mt-2 inline-block text-sm underline underline-offset-4"
                href="/settings/security"
              >
                {s.fixIt}
              </Link>
            </section>
          ) : null}

          <main
            id="main"
            className={`w-full px-5 py-8 ${pathname === "/tasks" ? "max-w-[96rem]" : "max-w-6xl"}`}
          >
            {children}
          </main>
        </div>
      </div>
    </>
  );
}

import Link from "next/link";

import type { Dictionary } from "@/i18n/dictionaries/types";
import type { Locale } from "@/i18n/locales";
import { LanguageDropdown } from "@/i18n/LanguageDropdown";
import { setThemeAction, signOutAction } from "@/app/(shell)/actions";
import type { RoleKey } from "@/db/schema/identity";
import type { Theme } from "@/lib/preferences";
import { NAV_DESTINATIONS, type NavKey } from "@/lib/roadmap";
import type { AuthenticatedUser } from "@/lib/sessions";
import { SidebarNav, type SidebarNavItem } from "@/components/SidebarNav";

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
  theme: Theme;
  mayEditPreferences: boolean;
  /** Unread notifications, for the sidebar badge. Zero renders no pill. */
  unreadNotifications?: number;
  dict: Dictionary;
  locale: Locale;
  children: React.ReactNode;
}

function roleLabel(dict: Dictionary, role: RoleKey): string {
  const labels: Record<string, string> = dict.roles;
  return labels[role] ?? role;
}

function initialsOf(user: AuthenticatedUser): string {
  const source = (user.name ?? user.email).trim();
  const words = source.split(/\s+/u).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => word[0]?.toLocaleUpperCase() ?? "")
    .join("");
}

export function Shell({
  user,
  securityState,
  pathname,
  allowed,
  theme,
  mayEditPreferences,
  unreadNotifications = 0,
  dict,
  locale,
  children,
}: ShellProps) {
  const s = dict.shell;
  const items: SidebarNavItem[] = NAV_DESTINATIONS.filter(
    (dest) => dest.permission === null || allowed[dest.key] !== false,
  ).map((dest) => ({
    key: dest.key,
    path: dest.path,
    match: dest.match,
    label: dict.nav[dest.key],
    badge: dest.key === "notifications" ? unreadNotifications : undefined,
    badgeLabel:
      dest.key === "notifications" && unreadNotifications > 0
        ? `${unreadNotifications} ${dict.notificationsPage.unreadCount}`
        : undefined,
  }));

  return (
    <div className="pmd-theme-root" data-theme={theme}>
      <a
        href="#main"
        className="skip-link bg-card border-border rounded-(--radius-card) border px-3 py-2 text-sm"
      >
        {s.skipToContent}
      </a>

      <input
        type="checkbox"
        id="pmd-nav-toggle"
        className="pmd-toggle-input"
        aria-label={s.openMenu}
      />

      <div className="pmd-shell">
        <aside id="pmd-sidebar" className="pmd-nav border-border bg-card border-e">
          <div className="pmd-nav-header border-border flex items-center justify-between border-b px-4 py-4">
            <Link href="/" className="flex min-w-0 items-center gap-3 font-semibold">
              <span className="bg-accent text-accent-foreground grid size-9 shrink-0 place-items-center rounded-xl text-sm">
                PM
              </span>
              <span className="truncate">{dict.app.name}</span>
            </Link>
            <label
              htmlFor="pmd-nav-toggle"
              className="pmd-nav-close hover:bg-muted cursor-pointer rounded-lg p-2"
              aria-label={s.closeMenu}
              title={s.closeMenu}
            >
              <span aria-hidden="true" className="text-xl leading-none">
                ×
              </span>
            </label>
          </div>

          <SidebarNav items={items} ariaLabel={dict.nav.heading} />
        </aside>

        <label htmlFor="pmd-nav-toggle" className="pmd-nav-backdrop" aria-label={s.closeMenu} />

        <div className="flex min-w-0 flex-col">
          <header className="pmd-topbar border-border bg-card/95 sticky top-0 z-40 flex items-center justify-between gap-3 border-b px-3 py-2.5 backdrop-blur sm:px-5">
            <div className="flex min-w-0 items-center gap-2.5">
              <label
                htmlFor="pmd-nav-toggle"
                className="pmd-menu-trigger hover:bg-muted cursor-pointer rounded-lg p-2"
                aria-label={s.openMenu}
                title={s.openMenu}
              >
                <span className="pmd-hamburger" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              </label>
              <Link href="/" className="truncate text-sm font-semibold sm:text-base">
                {dict.app.name}
              </Link>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {mayEditPreferences ? (
                <div
                  className="border-border bg-muted hidden items-center rounded-xl border p-0.5 sm:flex"
                  aria-label={dict.settings.profile.theme}
                >
                  {(["system", "light", "dark"] as const).map((value) => (
                    <form action={setThemeAction} key={value}>
                      <input type="hidden" name="next" value={pathname} />
                      <input type="hidden" name="theme" value={value} />
                      <button
                        type="submit"
                        value={value}
                        className={`grid size-8 place-items-center rounded-lg text-sm transition-colors ${
                          theme === value
                            ? "bg-card text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                        aria-pressed={theme === value}
                        title={dict.settings.profile.themeValues[value]}
                      >
                        <span aria-hidden="true">
                          {value === "system" ? "◐" : value === "light" ? "☀" : "☾"}
                        </span>
                        <span className="sr-only">{dict.settings.profile.themeValues[value]}</span>
                      </button>
                    </form>
                  ))}
                </div>
              ) : null}

              <LanguageDropdown locale={locale} />

              <details className="pmd-account-menu group relative">
                <summary className="hover:bg-muted flex cursor-pointer list-none items-center gap-2 rounded-xl p-1.5 pe-2 [&::-webkit-details-marker]:hidden">
                  <span className="bg-accent/15 text-accent grid size-8 place-items-center rounded-lg text-xs font-bold">
                    {initialsOf(user)}
                  </span>
                  <span className="hidden max-w-36 text-start md:block">
                    <span className="block truncate text-sm font-medium">
                      {user.name ?? user.email}
                    </span>
                    <span className="text-muted-foreground block truncate text-xs">
                      {roleLabel(dict, user.role)}
                    </span>
                  </span>
                  <span aria-hidden="true" className="text-muted-foreground text-xs">
                    ⌄
                  </span>
                  <span className="sr-only">{s.account}</span>
                </summary>
                <div className="border-border bg-card absolute end-0 top-[calc(100%+0.5rem)] w-72 rounded-2xl border p-2 shadow-xl">
                  <div className="border-border border-b px-3 py-2.5">
                    <p className="font-medium">{user.name ?? user.email}</p>
                    <p className="text-muted-foreground truncate text-sm" dir="ltr">
                      {user.email}
                    </p>
                    <p className="text-muted-foreground mt-1 text-xs">
                      {s.role}: <span data-value={user.role}>{roleLabel(dict, user.role)}</span>
                    </p>
                  </div>
                  <div className="grid gap-1 py-2 text-sm">
                    <Link className="hover:bg-muted rounded-lg px-3 py-2" href="/settings/profile">
                      {dict.nav.profile}
                    </Link>
                    <Link className="hover:bg-muted rounded-lg px-3 py-2" href="/settings">
                      {dict.nav.settings}
                    </Link>
                  </div>
                  <form action={signOutAction} className="border-border border-t pt-2">
                    <button
                      type="submit"
                      className="hover:bg-muted text-danger w-full rounded-lg px-3 py-2 text-start text-sm font-medium"
                    >
                      {dict.auth.signOut}
                    </button>
                  </form>
                </div>
              </details>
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
    </div>
  );
}

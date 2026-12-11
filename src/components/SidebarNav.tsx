"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { NavIcon } from "@/components/NavIcon";
import { isDestinationActive, type NavKey } from "@/lib/roadmap";

export interface SidebarNavItem {
  key: NavKey;
  path: string;
  match: "exact" | "prefix";
  label: string;
  /** Unread count rendered as a pill; omitted or zero renders nothing. */
  badge?: number;
  /** Read by screen readers in place of the number, e.g. "3 unread". */
  badgeLabel?: string;
}

/**
 * The sidebar destination list.
 *
 * The active marker has to follow client-side navigation, and a Server Component
 * cannot read the current URL (layouts are intentionally preserved across
 * navigations, so the `pathname` handed to the shell by the layout would go
 * stale the moment a link is followed). This list is therefore a small client
 * island built on `usePathname()`; it is still rendered into HTML on the first
 * request, so the highlighted item is correct before hydration and with
 * JavaScript disabled.
 */
export function SidebarNav({
  items,
  ariaLabel,
}: {
  items: readonly SidebarNavItem[];
  ariaLabel: string;
}) {
  const pathname = usePathname();

  return (
    <nav aria-label={ariaLabel} className="min-h-0 flex-1 overflow-y-auto p-3">
      <ul className="flex flex-col gap-1.5">
        {items.map((item) => {
          const active = isDestinationActive(item, pathname);
          return (
            <li key={item.key}>
              <Link
                href={item.path}
                aria-current={active ? "page" : undefined}
                className={`pmd-nav-item flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition-colors ${
                  active
                    ? "pmd-nav-active bg-accent/12 text-accent font-semibold"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <NavIcon name={item.key} />
                <span className="whitespace-nowrap">{item.label}</span>
                {item.badge && item.badge > 0 ? (
                  <span
                    className="bg-accent text-accent-foreground ms-auto rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums"
                    aria-label={item.badgeLabel}
                  >
                    {item.badge > 99 ? "99+" : item.badge}
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

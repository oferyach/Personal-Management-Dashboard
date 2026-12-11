"use client";

import { setLocaleAction } from "./actions";
import { otherLocale, type Locale } from "./locales";
import { usePathname } from "next/navigation";
import { useState, useTransition } from "react";

const LOCALE_ICONS: Record<Locale, string> = {
  he: "🇮🇱",
  en: "🇬🇧",
};

const LOCALE_NAMES: Record<Locale, string> = {
  he: "עברית",
  en: "English",
};

/**
 * Simple dropdown language toggle for the top header.
 * Shows current language icon + name, dropdown to switch.
 *
 * The return path is read from the router rather than passed in: the header lives
 * in the shell layout, which the router preserves across navigations, so a path
 * rendered by the server would send the user back to the page they started on.
 */
export function LanguageDropdown({ locale }: { locale: Locale }) {
  const [isPending, startTransition] = useTransition();
  const [isOpen, setIsOpen] = useState(false);
  const target = otherLocale(locale);
  const nextPath = usePathname();

  const handleSelect = () => {
    setIsOpen(false);
    startTransition(() => {
      const form = new FormData();
      form.set("locale", target);
      form.set("next", nextPath);
      void setLocaleAction(form);
    });
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        disabled={isPending}
        className="text-muted-foreground hover:bg-muted hover:text-foreground flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm"
        aria-expanded={isOpen}
        aria-haspopup="listbox"
      >
        <span className="text-base">{LOCALE_ICONS[locale]}</span>
        <span className="hidden sm:inline">{LOCALE_NAMES[locale]}</span>
        <svg
          className={`h-4 w-4 transition-transform ${isOpen ? "rotate-180" : ""}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {isOpen && (
        <>
          {/* Backdrop */}
          <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />

          {/* Dropdown */}
          <div
            className="bg-card absolute top-full right-0 z-50 mt-1 min-w-[140px] rounded-lg border p-1 shadow-lg"
            role="listbox"
          >
            {(["he", "en"] as Locale[]).map((l) => (
              <button
                key={l}
                type="button"
                onClick={handleSelect}
                disabled={isPending}
                className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm ${
                  locale === l
                    ? "bg-accent/15 text-accent font-medium"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
                role="option"
                aria-selected={locale === l}
              >
                <span className="text-base">{LOCALE_ICONS[l]}</span>
                <span>{LOCALE_NAMES[l]}</span>
                {locale === l && (
                  <svg className="ml-auto h-4 w-4" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      fillRule="evenodd"
                      d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                      clipRule="evenodd"
                    />
                  </svg>
                )}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

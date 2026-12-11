"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { recordAudit } from "@/lib/audit";
import { isTheme, PreferenceError, savePreferences } from "@/lib/preferences";
import { actionContext, signOutCurrentSession } from "@/lib/requestAuth";

function safeInternalPath(value: FormDataEntryValue | null): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//")
    ? value
    : "/";
}

function pathWithNotice(path: string, notice: NoticeCode): string {
  return `${path}${path.includes("?") ? "&" : "?"}notice=${notice}`;
}

/** Updates the shell theme immediately without requiring the full profile form. */
export async function setThemeAction(formData: FormData): Promise<never> {
  const next = safeInternalPath(formData.get("next"));
  const rawTheme = formData.get("theme");
  if (!isTheme(rawTheme)) redirect(pathWithNotice(next, "invalid_input"));

  let notice: NoticeCode | null = null;
  try {
    const ctx = await actionContext();
    await mustAllow(ctx, "settings.edit_own");
    savePreferences(ctx.user.id, { theme: rawTheme });
    recordAudit({
      action: "preferences_updated",
      outcome: "success",
      actorUserId: ctx.user.id,
      sessionId: ctx.user.session.id,
      targetKind: "preferences",
      targetId: ctx.user.id,
      detail: { theme: rawTheme },
      headers: ctx.headers,
    });
    revalidatePath("/", "layout");
  } catch (error) {
    notice =
      error instanceof ActionError
        ? error.notice
        : error instanceof PreferenceError
          ? "invalid_input"
          : "failed";
  }

  redirect(notice ? pathWithNotice(next, notice) : next);
}

/**
 * Signing out is a form POST, so it works with JavaScript disabled (1.6). The
 * session row is deleted server-side; a client that "clears its cookies" cannot
 * sign anything out.
 */
export async function signOutAction(): Promise<void> {
  await signOutCurrentSession();
  redirect("/login?reason=signedOut");
}

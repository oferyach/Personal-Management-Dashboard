/**
 * Announcement claims.
 *
 * A saved change is announced by an address that names it (`/tasks?done=…`), and
 * that address stays in the location bar after the save. Reloading it is not a
 * second save, so it must not announce again. Nothing client-side can decide
 * this: a reload carries no marker of what was already read.
 *
 * The claim is therefore server-side and bound to the change itself — the newest
 * `updated_at` this account owns. The first arrival of an address after a change
 * claims that stamp and announces it; a later arrival of the same code with the
 * same stamp is a re-read and answers nothing. The code is part of the claim key,
 * so the first share after a create is still announced even when sharing leaves
 * the stamp alone.
 *
 * State lives in `system_meta`, whose key is the pair (account, code). The list
 * keeps reporting the change itself through its updated column, so suppressing a
 * re-read hides no fact about the saved state.
 */
import { desc, eq } from "drizzle-orm";

import { getDb } from "@/db/client";
import { projects, systemMeta, tasks } from "@/db/schema";
import type { Actor } from "@/lib/rbac";

const CLAIM_PREFIX = "announcement";

function claimKey(userId: string, code: string): string {
  return `${CLAIM_PREFIX}:${userId}:${code}`;
}

/**
 * Claims one stamp for one code, then records it. Shared by both consoles: the
 * table the stamp is read from differs, the claim rule does not.
 */
async function claimOnce(actor: Actor, code: string, stamp: string): Promise<boolean> {
  const key = claimKey(actor.userId, code);
  const [claimed] = await getDb()
    .select({ value: systemMeta.value })
    .from(systemMeta)
    .where(eq(systemMeta.key, key))
    .limit(1);
  if (claimed?.value === stamp) return false;

  await getDb()
    .insert(systemMeta)
    .values({ key, value: stamp, updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: systemMeta.key,
      set: { value: stamp, updatedAt: new Date().toISOString() },
    });
  return true;
}

/** Newest `tasks.updated_at` this account owns; "" when it has no tasks. */
async function newestTaskStamp(actor: Actor): Promise<string> {
  const [newest] = await getDb()
    .select({ stamp: tasks.updatedAt })
    .from(tasks)
    .where(eq(tasks.ownerUserId, actor.userId))
    .orderBy(desc(tasks.updatedAt))
    .limit(1);
  return newest?.stamp ?? "";
}

/** Newest `projects.updated_at` this account owns; "" when it has no projects. */
async function newestProjectStamp(actor: Actor): Promise<string> {
  const [newest] = await getDb()
    .select({ stamp: projects.updatedAt })
    .from(projects)
    .where(eq(projects.ownerUserId, actor.userId))
    .orderBy(desc(projects.updatedAt))
    .limit(1);
  return newest?.stamp ?? "";
}

export async function isFreshAnnouncement(actor: Actor, code: string): Promise<boolean> {
  // The change this address announces is the newest one the account owns. A
  // save moves that stamp; a reload does not.
  return claimOnce(actor, code, await newestTaskStamp(actor));
}

/**
 * The project console's variant of the same rule. Project edits move
 * `projects.updated_at` — including a task assignment, which stamps the task
 * rather than the project, so an assignment is announced against the account's
 * newest project stamp exactly once, the same way a task change is.
 */
export async function isFreshProjectAnnouncement(actor: Actor, code: string): Promise<boolean> {
  return claimOnce(actor, code, await newestProjectStamp(actor));
}

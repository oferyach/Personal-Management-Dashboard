import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { resetTestDatabase, closeTestDatabases } from "../helpers/testDb";
import { getDb } from "@/db/client";
import { tasks } from "@/db/schema";
import { eq } from "drizzle-orm";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import type { Actor } from "@/lib/rbac";
import {
  addMember,
  assignTaskToProject,
  createProject,
  deleteProject,
  getProject,
  getProjectStats,
  listMembers,
  listProjects,
  removeMember,
  updateProject,
} from "@/lib/projects";
import { ProductivityError } from "@/lib/productivity";
import { listTasks } from "@/lib/tasks";

/**
 * @test-database-registry-scope
 */
describe("projects service", () => {
  const PASSWORD = "Projects-Service-Password-2026!";
  let admin: Actor;
  let projectId = "";

  function actorFor(user: { id: string; role: Actor["role"] }): Actor {
    return { userId: user.id, role: user.role, twoFactorEnabled: true, sessionFresh: true };
  }

  beforeEach(async () => {
    resetTestDatabase("projects");
    resetAuthInstance();
    const created = await createFirstAdmin({
      name: "Project Admin",
      email: "projects-admin@example.internal",
      password: PASSWORD,
      role: "admin",
    });
    admin = actorFor({ id: created.id, role: created.role });
  });
  afterAll(() => {
    closeTestDatabases();
  });

  /** Second, ordinary account; the user role carries SELF_SERVICE grants. */
  async function createMember(): Promise<{ id: string; actor: Actor }> {
    const result = await createFirstAdmin({
      name: `Member ${randomUUID().slice(0, 8)}`,
      email: `member-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "user",
    });
    return { id: result.id, actor: actorFor({ id: result.id, role: result.role }) };
  }

  async function insertTask(fields: {
    title: string;
    status?: string;
    progress?: number;
    dueAt?: string | null;
    projectId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id,
        ownerUserId: admin.userId,
        title: fields.title,
        description: null,
        status: (fields.status ?? "todo") as never,
        priority: "medium",
        parentId: null,
        assigneeId: null,
        createdAt: now,
        updatedAt: now,
        dueAt: fields.dueAt === undefined ? null : fields.dueAt,
        reminderMinutes: null,
        progress: fields.progress ?? 0,
        completedAt: fields.status === "done" ? now : null,
        projectId: fields.projectId ?? null,
      });
    return id;
  }

  async function freshProject(name = "Website revamp"): Promise<string> {
    const created = await createProject(admin, {
      actor: admin,
      name,
      description: null,
      status: "active",
      progressMode: "computed",
    });
    return created.id;
  }

  const reasonOf = (error: unknown): string | null =>
    error instanceof ProductivityError ? error.reason : null;

  it("creates, reads, updates and deletes a project", async () => {
    projectId = await freshProject();
    expect((await getProject(admin, projectId)).name).toBe("Website revamp");

    const renamed = await updateProject(admin, {
      actor: admin,
      projectId,
      name: "Website revamp v2",
    });
    expect(renamed.name).toBe("Website revamp v2");

    const paused = await updateProject(admin, { actor: admin, projectId, status: "paused" });
    expect(paused.status).toBe("paused");

    const listed = await listProjects({ actor: admin });
    expect(listed.projects.map((item) => item.id)).toContain(projectId);

    await deleteProject(admin, projectId);
    await expect(getProject(admin, projectId)).rejects.toBeInstanceOf(ProductivityError);
  });

  it("guessing another user's project id is indistinguishable from a missing one", async () => {
    projectId = await freshProject();
    const other = await createMember();
    const error = await getProject(other.actor, projectId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(reasonOf(error)).toBe("not_found");
  });

  it("manages members and refuses to remove the owner", async () => {
    projectId = await freshProject();
    const member = await createMember();

    await addMember(admin, projectId, member.id);
    expect((await listMembers(admin, projectId)).some((row) => row.userId === member.id)).toBe(
      true,
    );

    expect(reasonOf(await removeMember(admin, projectId, member.id).catch((e: unknown) => e))).toBe(
      null,
    );
    expect(
      reasonOf(await removeMember(admin, projectId, admin.userId).catch((e: unknown) => e)),
    ).toBe("member_is_owner");

    expect((await listMembers(admin, projectId)).some((row) => row.userId === member.id)).toBe(
      false,
    );
  });

  it("computes live stats: remaining, overdue and next deadline", async () => {
    projectId = await freshProject();
    await insertTask({ title: "Done", status: "done", progress: 100, projectId });
    await insertTask({
      title: "Overdue",
      status: "todo",
      dueAt: "2020-01-01T00:00:00.000Z",
      projectId,
    });
    await insertTask({
      title: "Later",
      status: "todo",
      dueAt: "2999-01-01T00:00:00.000Z",
      projectId,
    });
    await insertTask({ title: "Undated", status: "in_progress", progress: 40, projectId });

    const stats = await getProjectStats(admin, projectId);
    expect(stats.totalTasks).toBe(4);
    expect(stats.completedTasks).toBe(1);
    expect(stats.remainingTasks).toBe(3);
    expect(stats.overdueTasks).toBe(1);
    expect(stats.nextDeadline).toBe("2999-01-01T00:00:00.000Z");
  });

  it("keeps manual progress independent and recomputes after a switch", async () => {
    projectId = await freshProject();
    await insertTask({ title: "Half", status: "in_progress", progress: 50, projectId });

    await updateProject(admin, {
      actor: admin,
      projectId,
      progressMode: "manual",
      manualProgress: 33,
    });
    expect((await getProjectStats(admin, projectId)).effectiveProgress).toBe(33);

    // Flipping back to computed must not rewrite the stored manual value.
    await updateProject(admin, { actor: admin, projectId, progressMode: "computed" });
    expect((await getProjectStats(admin, projectId)).effectiveProgress).toBe(50);
    expect((await getProject(admin, projectId)).manualProgress).toBe(33);
  });

  it("assigns and unassigns tasks", async () => {
    projectId = await freshProject();
    const taskId = await insertTask({ title: "Mobile app", projectId: null });

    await assignTaskToProject(admin, taskId, projectId);
    const [linked] = await getDb()
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    expect(linked?.projectId).toBe(projectId);
    expect(
      (await listTasks({ actor: admin, pageSize: 200 })).tasks.find((task) => task.id === taskId)
        ?.projectId,
    ).toBe(projectId);

    await assignTaskToProject(admin, taskId, null);
    const [cleared] = await getDb()
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    expect(cleared?.projectId).toBeNull();
    expect(
      (await listTasks({ actor: admin, pageSize: 200 })).tasks.find((task) => task.id === taskId)
        ?.projectId,
    ).toBeNull();
  });

  it("rejects assignment by a non-member outsider", async () => {
    projectId = await freshProject();
    const taskId = await insertTask({ title: "Guarded", projectId: null });
    const outsider = await createMember();

    const error = await assignTaskToProject(outsider.actor, taskId, projectId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(reasonOf(error)).toBe("not_authorized");
  });

  it("lists only projects the actor can see", async () => {
    projectId = await freshProject();
    const member = await createMember();
    const listed = await listProjects({ actor: member.actor });
    expect(listed.projects.map((item) => item.id)).not.toContain(projectId);
  });
});

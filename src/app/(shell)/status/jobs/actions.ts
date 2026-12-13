"use server";

import { redirect } from "next/navigation";

import { mustAllow } from "@/lib/actionGuard";
import { ActionError } from "@/lib/actionError";
import { recordAudit } from "@/lib/audit";
import { retryJob } from "@/lib/jobs";
import { actionContext } from "@/lib/requestAuth";

/**
 * Server Action for worker administration (3I). One effect: re-queue a failed
 * job.
 *
 * The page guard is not the safety boundary — a POST reaches this function
 * without ever rendering the page, so `mustAllow` re-checks the permission,
 * audits the denial, and rate-limits the retry. The audit row records the job
 * id only: a reminder job's payload names its recipient, and the Activity view
 * must not leak it.
 */

const JOBS_PATH = "/status/jobs";

function redirectWith(params: Record<string, string>): never {
  redirect(`${JOBS_PATH}?${new URLSearchParams(params).toString()}`);
}

export async function retryJobAction(formData: FormData): Promise<never> {
  const raw = formData.get("jobId");
  const jobId = typeof raw === "string" ? raw.trim() : "";
  if (jobId === "") return redirectWith({ notice: "invalid_input" });

  try {
    const ctx = await actionContext();
    await mustAllow(ctx, "system.jobs.manage");

    if (!retryJob(jobId)) {
      // The job is gone, or it is not in a state that can be retried. Either
      // way the operator's intent did not apply; say so honestly.
      return redirectWith({ notice: "not_found" });
    }

    recordAudit({
      action: "job_retried",
      outcome: "success",
      actorUserId: ctx.user.id,
      targetKind: "job",
      targetId: jobId,
      headers: ctx.headers,
    });
    return redirectWith({ done: "job_retried" });
  } catch (error) {
    if (error instanceof ActionError) return redirectWith({ notice: error.notice });
    return redirectWith({ notice: "failed" });
  }
}

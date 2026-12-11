import { SectionCard, SelectField, SubmitButton } from "@/components/forms";
import type { Dictionary } from "@/i18n/dictionaries/types";
import type { ProjectRecord } from "@/lib/projects";
import { linkAssetAction, unlinkAssetAction } from "../actions";

type AssetCopy = Dictionary["assetsPage"];

/**
 * The project links of one asset.
 *
 * Many-to-many, unlike a task's single project: the same file can be evidence for
 * two projects, and forcing one would push people toward duplicates.
 *
 * Every control here is a plain form. The list of attachable projects is decided
 * on the server — the actor's own projects plus those they are a member of — and
 * `linkAssetToProject` re-checks membership before writing, so this screen is a
 * convenience rather than the gate.
 */
export function AssetProjects({
  linked,
  candidates,
  assetId,
  labels,
}: {
  linked: ProjectRecord[];
  candidates: ProjectRecord[];
  assetId: string;
  labels: AssetCopy;
}) {
  const t = labels.projects;
  const statusLabel = (status: string): string =>
    ({
      active: t.statusActive,
      paused: t.statusPaused,
      completed: t.statusCompleted,
      cancelled: t.statusCancelled,
    })[status] ?? status;

  return (
    <SectionCard title={t.title} body={t.subtitle}>
      {linked.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t.empty}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {linked.map((project) => (
            <li
              key={project.id}
              className="border-border flex items-center justify-between gap-3 border-b pb-2 last:border-0"
            >
              <span className="text-sm">
                <a
                  className="text-accent font-medium hover:underline"
                  href={`/projects?project=${project.id}`}
                >
                  {project.name}
                </a>
                <span className="text-muted-foreground ms-2 text-xs">
                  {statusLabel(project.status)}
                </span>
              </span>
              <form action={unlinkAssetAction}>
                <input type="hidden" name="assetId" value={assetId} />
                <input type="hidden" name="projectId" value={project.id} />
                <SubmitButton label={t.unlinkSubmit} variant="secondary" />
              </form>
            </li>
          ))}
        </ul>
      )}

      {candidates.length === 0 ? (
        <p className="text-muted-foreground mt-4 text-sm">{t.noProjects}</p>
      ) : (
        <form
          action={linkAssetAction}
          className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <input type="hidden" name="assetId" value={assetId} />
          <div className="flex-1">
            <SelectField
              name="projectId"
              label={t.projectLabel}
              value={candidates[0]?.id ?? ""}
              options={candidates.map((project) => ({ value: project.id, label: project.name }))}
              required
            />
          </div>
          <SubmitButton label={t.linkSubmit} />
        </form>
      )}
    </SectionCard>
  );
}

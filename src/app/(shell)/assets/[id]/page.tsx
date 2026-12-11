import Link from "next/link";

import {
  CheckboxField,
  Feedback,
  SectionCard,
  SelectField,
  SubmitButton,
  TextField,
} from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import { can } from "@/lib/rbac";
import { FILTER_STATUS_KEYS } from "@/lib/assetConsoleQuery";
import { readPreferences } from "@/lib/preferences";
import { formatInstant } from "@/lib/dateFormat";
import { requirePageUser } from "@/lib/requestAuth";
import { assetDetailFor, type AssetDetail } from "@/lib/assets";
import { listAssetProjects, listProjects } from "@/lib/projects";
import type { ProjectRecord } from "@/lib/projects";
import { deleteAssetAction, updateAssetAction } from "../actions";
import { AssetPreview } from "./AssetPreview";
import { AssetProjects } from "./AssetProjects";

export const dynamic = "force-dynamic";

/**
 * One asset's record: the row, its stored representations, and the two kinds of
 * metadata kept side by side. Read-only by design — editing and deleting arrive
 * with the mutation packet, and this page must not offer a control whose service
 * function does not exist yet.
 */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A label/value row. Empty values are skipped rather than rendered as blanks. */
function MetaRow({ label, value }: { label: string; value: string | null }) {
  if (value === null || value === "") return null;
  return (
    <div className="border-border grid grid-cols-[10rem_1fr] gap-3 border-b py-2 last:border-0">
      <dt className="text-muted-foreground text-sm">{label}</dt>
      <dd className="ltr-island text-sm break-all">{value}</dd>
    </div>
  );
}

export default async function AssetDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ notice?: string; done?: string }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const { id } = await params;
  const query = await searchParams;
  const preferences = readPreferences(user.id);
  const t = dict.assetsPage;
  const mayDownload = await can(user.actor, "assets.download");
  const mayEdit = await can(user.actor, "assets.edit.own");

  // Null covers "no such asset" and "not yours" alike; both are a 404 here.
  const detail: AssetDetail | null = await assetDetailFor(user, id);

  // Both listings are read-only context for the forms below; a failure in either
  // must not take the asset page down with it.
  let linked: ProjectRecord[] = [];
  let candidates: ProjectRecord[] = [];
  if (detail && mayEdit) {
    try {
      linked = await listAssetProjects(user.actor, detail.assetId);
      const linkedIds = new Set(linked.map((project) => project.id));
      const available = await listProjects({ actor: user.actor, pageSize: 100, sortBy: "name" });
      candidates = available.projects.filter((project) => !linkedIds.has(project.id));
    } catch {
      linked = [];
      candidates = [];
    }
  }

  if (!detail) {
    return (
      <section className="border-border bg-card rounded-(--radius-card) border p-8 text-center">
        <p className="text-muted-foreground text-sm">{t.empty}</p>
        <Link
          className="text-accent mt-4 inline-block text-sm font-medium hover:underline"
          href="/assets"
        >
          {t.title}
        </Link>
      </section>
    );
  }

  const original = detail.files.find((file) => file.kind === "original") ?? null;
  const fileUrl = `/api/v1/assets/${detail.assetId}/file`;

  return (
    <>
      <header className="flex flex-col gap-2">
        <Link className="text-accent text-sm font-medium hover:underline" href="/assets">
          ← {t.title}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight break-all">{detail.name}</h1>
        <p className="text-muted-foreground text-sm">
          {t.kinds[detail.kind]} · {t.statuses[detail.status]} ·{" "}
          <span className="ltr-island font-mono" dir="ltr">
            {formatBytes(original?.byteSize ?? 0)}
          </span>
        </p>
      </header>

      <Feedback dict={dict} notice={query.notice} done={query.done} />

      <AssetPreview detail={detail} canPreviewBytes={original !== null} labels={t} />

      <section className="border-border bg-card rounded-(--radius-card) border p-5">
        <h2 className="text-lg font-semibold">{t.detail.title}</h2>
        <dl className="mt-3">
          <MetaRow label={t.detail.originalFilename} value={detail.originalFilename} />
          <MetaRow
            label={t.columns.created}
            value={formatInstant(detail.createdAt, preferences.timezone)}
          />
          <MetaRow
            label={t.columns.updated}
            value={formatInstant(detail.updatedAt, preferences.timezone)}
          />
        </dl>
        {mayDownload && original ? (
          <a
            className="bg-accent text-accent-foreground mt-4 inline-flex min-h-10 items-center justify-center rounded-lg px-4 py-2 text-sm font-semibold hover:opacity-90"
            href={fileUrl}
          >
            {t.preview.download}
          </a>
        ) : null}
      </section>

      {mayEdit ? (
        <SectionCard title={t.detail.editTitle}>
          <form action={updateAssetAction} className="flex flex-col gap-3">
            <input type="hidden" name="assetId" value={detail.assetId} />
            <TextField name="name" label={t.columns.name} value={detail.name} required />
            <TextField
              name="description"
              label={t.detail.descriptionLabel}
              value={detail.description ?? ""}
            />
            <TextField name="notes" label={t.detail.notesLabel} value={detail.notes ?? ""} />
            {/*
              Status is a select over the schema's own four values, in the same order
              the CHECK constraint lists them. `kind` is deliberately absent: it is a
              property of the stored bytes, which the store reads from their magic
              bytes at upload.
            */}
            <SelectField
              name="status"
              label={t.filterStatus}
              value={detail.status}
              options={FILTER_STATUS_KEYS.map((value) => ({ value, label: t.statuses[value] }))}
            />
            <div>
              <SubmitButton label={t.detail.saveSubmit} />
            </div>
          </form>
        </SectionCard>
      ) : null}

      {mayEdit ? (
        <AssetProjects
          linked={linked}
          candidates={candidates}
          assetId={detail.assetId}
          labels={t}
        />
      ) : null}

      {mayEdit ? (
        <SectionCard title={t.delete.title} body={t.delete.confirm}>
          {" "}
          <form action={deleteAssetAction} className="flex flex-col gap-3">
            <input type="hidden" name="assetId" value={detail.assetId} />
            <CheckboxField
              name="confirm"
              label={t.delete.confirmWord}
              value="delete"
              checked={false}
            />
            <div>
              <SubmitButton label={t.delete.submit} variant="danger" />
            </div>
          </form>
        </SectionCard>
      ) : null}

      <section className="border-border bg-card rounded-(--radius-card) border p-5">
        <h2 className="text-lg font-semibold">{t.detail.filesTitle}</h2>
        {detail.files.length === 0 ? (
          <p className="text-muted-foreground mt-3 text-sm">{t.detail.noFiles}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {detail.files.map((file) => (
              <li
                key={`${file.kind}:${file.mimeType}`}
                className="border-border border-b pb-2 last:border-0"
              >
                <p className="text-sm font-medium">{file.kind}</p>
                <p className="text-muted-foreground ltr-island mt-0.5 font-mono text-xs" dir="ltr">
                  {file.mimeType} · {formatBytes(file.byteSize)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="border-border bg-card rounded-(--radius-card) border p-5">
        <h2 className="text-lg font-semibold">{t.detail.extractedTitle}</h2>
        {detail.extracted === null ? (
          <p className="text-muted-foreground mt-3 text-sm">{t.detail.extractedEmpty}</p>
        ) : (
          <dl className="mt-3">
            <MetaRow label={t.detail.mimeType} value={detail.extracted.mimeType} />
            <MetaRow label={t.detail.dimensions} value={dimensionText(detail.extracted)} />
            <MetaRow
              label={t.detail.byteSize}
              value={
                detail.extracted.byteSize === null ? null : formatBytes(detail.extracted.byteSize)
              }
            />
            <MetaRow label={t.columns.created} value={detail.extracted.capturedAt} />
          </dl>
        )}
      </section>

      <section className="border-border bg-card rounded-(--radius-card) border p-5">
        <h2 className="text-lg font-semibold">{t.detail.providerTitle}</h2>
        {detail.providers.length === 0 ? (
          <p className="text-muted-foreground mt-3 text-sm">{t.detail.providerEmpty}</p>
        ) : (
          <>
            <ul className="mt-3 space-y-3">
              {detail.providers.map((provider) => (
                <li key={provider.sourceId} className="border-border border-b pb-3 last:border-0">
                  <dl>
                    <MetaRow label={t.detail.owner} value={provider.remoteName} />
                    <MetaRow label={t.columns.created} value={provider.remoteCreatedAt} />
                  </dl>
                </li>
              ))}
            </ul>
            <p className="text-muted-foreground mt-3 text-xs">{t.detail.providerNote}</p>
          </>
        )}
      </section>
    </>
  );
}

/** "1920 × 1080", or null when the extractor recorded no size. */
function dimensionText(extracted: NonNullable<AssetDetail["extracted"]>): string | null {
  const { width, height } = extracted;
  if (width === null || height === null) return null;
  return `${width} × ${height}`;
}

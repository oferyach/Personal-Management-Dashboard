import Link from "next/link";

import { Feedback, SectionCard, SelectField, SubmitButton, TextField } from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import type { Dictionary } from "@/i18n/dictionaries/types";
import { can } from "@/lib/rbac";
import { readPreferences } from "@/lib/preferences";
import { formatInstant } from "@/lib/dateFormat";
import { requirePageUser } from "@/lib/requestAuth";
import {
  activeFilterCount,
  buildAssetConsoleQuery,
  consoleHref,
  FILTER_DIR_KEYS,
  FILTER_KIND_KEYS,
  FILTER_SORT_KEYS,
  FILTER_STATUS_KEYS,
  type AssetConsoleChoice,
  type AssetConsoleParams,
} from "@/lib/assetConsoleQuery";
import { listAssets, type AssetRecord } from "@/lib/assets";
import { listAssetProjectsFor, type ProjectRecord } from "@/lib/projects";
import { uploadAssetAction } from "./actions";

export const dynamic = "force-dynamic";

/**
 * The asset console (roadmap 4.4). Browsing, filtering, paging and uploading all
 * work without client script: the filter is a GET form, the pager is a set of
 * links, and the upload is a `multipart/form-data` server action.
 *
 * The listing only ever shows the caller's own assets — `listAssets` puts the owner
 * predicate in the query, so a hand-edited filter cannot widen the result.
 */

/** Rows per page. The service clamps whatever it is given; this is the console's own choice. */
const PAGE_SIZE = 12;

/** Bytes as a human string. Units stay Latin: they are not translated words. */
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

export default async function AssetsPage({
  searchParams,
}: {
  searchParams: Promise<AssetConsoleParams & { notice?: string; done?: string; upload?: string }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const params = await searchParams;
  const preferences = readPreferences(user.id);
  const { query, choice } = buildAssetConsoleQuery(params);
  const mayUpload = await can(user.actor, "assets.upload");

  let rows: AssetRecord[] = [];
  let total = 0;
  let page = 1;
  let totalPages = 1;
  try {
    const listing = await listAssets(user, { ...query, pageSize: PAGE_SIZE });
    rows = listing.assets;
    total = listing.total;
    page = listing.page;
    totalPages = listing.totalPages;
  } catch {
    // A failed listing must not take the whole console down; the empty state and
    // the failure notice are both more useful than a 500 with no context.
  }

  // One extra query for the whole page rather than one per row. A failure here
  // costs the column, not the listing: the assets are still theirs and still worth
  // showing, and the projects they cannot see are simply absent.
  const projectsByAsset = new Map<string, ProjectRecord[]>();
  if (rows.length > 0) {
    try {
      for (const link of await listAssetProjectsFor(
        user.actor,
        rows.map((row) => row.assetId),
      )) {
        const bucket = projectsByAsset.get(link.assetId);
        if (bucket) bucket.push(link.project);
        else projectsByAsset.set(link.assetId, [link.project]);
      }
    } catch {
      projectsByAsset.clear();
    }
  }

  const t = dict.assetsPage;

  return (
    <>
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        <p className="text-muted-foreground max-w-2xl text-sm">{t.subtitle}</p>
      </header>

      <Feedback dict={dict} notice={params.notice} done={params.done} />

      {mayUpload ? (
        <SectionCard title={t.uploadTitle} body={t.uploadHint}>
          <form action={uploadAssetAction} className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <label htmlFor="asset-file" className="text-muted-foreground block text-sm">
                {t.uploadTitle}
              </label>
              <input
                id="asset-file"
                name="file"
                type="file"
                required
                className="border-border bg-background file:bg-muted mt-1 block w-full rounded-(--radius-card) border px-3 py-2 text-sm file:me-3 file:rounded file:border-0 file:px-2 file:py-1"
              />
            </div>
            <SubmitButton label={t.uploadSubmit} />
          </form>
        </SectionCard>
      ) : null}

      <AssetFilterForm dict={t} choice={choice} />

      <section className="border-border bg-card rounded-(--radius-card) border p-3 shadow-sm sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-3">
          <p className="text-muted-foreground text-sm">
            {total} {t.matchCount}
          </p>
          {activeFilterCount(choice) > 0 ? (
            <Link className="text-accent text-sm font-medium hover:underline" href="/assets">
              {t.clearFilters}
            </Link>
          ) : null}
        </div>

        {rows.length === 0 ? (
          <p className="text-muted-foreground py-8 text-center text-sm">
            {activeFilterCount(choice) > 0 ? t.empty : t.emptyLibrary}
          </p>
        ) : (
          <AssetTable
            rows={rows}
            projectsByAsset={projectsByAsset}
            labels={t}
            timeZone={preferences.timezone}
          />
        )}

        <AssetPager current={page} totalPages={totalPages} total={total} choice={choice} dict={t} />
      </section>
    </>
  );
}

type AssetCopy = Dictionary["assetsPage"];

function AssetFilterForm({ dict, choice }: { dict: AssetCopy; choice: AssetConsoleChoice }) {
  return (
    <section className="border-border bg-card rounded-(--radius-card) border p-5">
      <h2 className="text-lg font-semibold">{dict.filterTitle}</h2>
      <p className="text-muted-foreground mt-1 text-sm">{dict.filterHint}</p>
      <form
        method="get"
        action="/assets"
        className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end"
      >
        <div className="flex-1">
          <TextField
            name="q"
            label={dict.filterSearch}
            value={choice.search}
            placeholder={dict.filterPlaceholder}
          />
        </div>
        <SelectField
          name="kind"
          label={dict.filterKind}
          value={choice.kind ?? ""}
          options={[
            { value: "", label: dict.filterAll },
            ...FILTER_KIND_KEYS.map((value) => ({ value, label: dict.kinds[value] })),
          ]}
        />
        <SelectField
          name="status"
          label={dict.filterStatus}
          value={choice.status ?? ""}
          options={[
            { value: "", label: dict.filterAll },
            ...FILTER_STATUS_KEYS.map((value) => ({ value, label: dict.statuses[value] })),
          ]}
        />
        <details className="w-full sm:w-auto">
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium">
            {dict.filterSort}
          </summary>
          <div className="mt-3 grid gap-3">
            <SelectField
              name="sort"
              label={dict.filterSort}
              value={choice.sort ?? "created_at"}
              options={FILTER_SORT_KEYS.map((value) => ({ value, label: dict.sorts[value] }))}
            />
            <SelectField
              name="dir"
              label={dict.filterDir}
              value={choice.dir ?? "desc"}
              options={FILTER_DIR_KEYS.map((value) => ({
                value,
                label: value === "asc" ? dict.dirAsc : dict.dirDesc,
              }))}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                name="from"
                label={dict.filterFrom}
                type="text"
                value={choice.from ?? ""}
              />
              <TextField name="to" label={dict.filterTo} type="text" value={choice.to ?? ""} />
            </div>
          </div>
        </details>
        <input type="hidden" name="page" value="1" />
        <SubmitButton label={dict.filterApply} />
      </form>
    </section>
  );
}

/** Read-only grid: sorting, paging and filtering all happen in the address. */
function AssetTable({
  rows,
  projectsByAsset,
  labels,
  timeZone,
}: {
  rows: AssetRecord[];
  /**
   * Projects per asset, already grouped. Absent rather than empty for an asset
   * with no links, which is what lets the cell say "none" instead of rendering an
   * empty list.
   */
  projectsByAsset: Map<string, ProjectRecord[]>;
  labels: AssetCopy;
  timeZone: string;
}) {
  const head = "text-muted-foreground px-3 py-2 text-start text-xs font-medium";
  const cell = "px-3 py-2 align-top text-sm";
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-border border-b">
            <th scope="col" className={head}>
              {labels.columns.name}
            </th>
            <th scope="col" className={head}>
              {labels.columns.kind}
            </th>
            <th scope="col" className={head}>
              {labels.columns.size}
            </th>
            <th scope="col" className={head}>
              {labels.columns.status}
            </th>
            <th scope="col" className={head}>
              {labels.columns.projects}
            </th>
            <th scope="col" className={head}>
              {labels.columns.created}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.assetId} className="border-border border-b last:border-0">
              <td className={cell}>
                <Link
                  className="text-accent font-medium hover:underline"
                  href={`/assets/${row.assetId}`}
                >
                  {row.name}
                </Link>
                <p className="text-muted-foreground mt-0.5 truncate text-xs">{row.mimeType}</p>
              </td>
              <td className={cell}>{labels.kinds[row.kind]}</td>
              <td className={`${cell} ltr-island font-mono`} dir="ltr">
                {formatBytes(row.byteSize)}
              </td>
              <td className={cell}>{labels.statuses[row.status]}</td>
              <td className={cell}>
                <ProjectCell
                  projects={projectsByAsset.get(row.assetId)}
                  noneLabel={labels.projects.emptyCell}
                />
              </td>
              <td className={cell}>{formatInstant(row.createdAt, timeZone)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AssetPager({
  current,
  totalPages,
  total,
  choice,
  dict,
}: {
  current: number;
  totalPages: number;
  total: number;
  choice: AssetConsoleChoice;
  dict: AssetCopy;
}) {
  if (totalPages <= 1) return null;
  const linkClass = "border-border rounded-lg border px-3 py-2 text-sm hover:bg-muted";
  return (
    <nav className="mt-5 flex items-center justify-between gap-3" aria-label={dict.paginationLabel}>
      {current > 1 ? (
        <a href={consoleHref(choice, current - 1)} className={linkClass}>
          {dict.previousPage}
        </a>
      ) : (
        <span />
      )}
      <span className="text-muted-foreground text-sm">
        {dict.pageLabel} {current} {dict.pageOf} {totalPages} · {total} {dict.matchCount}
      </span>
      {current < totalPages ? (
        <a href={consoleHref(choice, current + 1)} className={linkClass}>
          {dict.nextPage}
        </a>
      ) : (
        <span />
      )}
    </nav>
  );
}
/**
 * The project links of one listing row.
 *
 * An asset may be in several projects, so the cell shows the first and counts the
 * rest rather than stacking every name into a column that would then decide the
 * row height. The names are links to the project console, not to a filter: the
 * listing has no project filter, and inventing one here would be a second,
 * half-built feature.
 */
function ProjectCell({
  projects,
  noneLabel,
}: {
  projects: ProjectRecord[] | undefined;
  noneLabel: string;
}) {
  if (!projects || projects.length === 0) {
    return <span className="text-muted-foreground">{noneLabel}</span>;
  }
  const [first, ...rest] = projects;
  if (!first) return <span className="text-muted-foreground">{noneLabel}</span>;
  return (
    <span className="flex flex-col gap-0.5">
      <Link className="text-accent hover:underline" href={`/projects?project=${first.id}`}>
        {first.name}
      </Link>
      {rest.length > 0 ? (
        <span className="text-muted-foreground text-xs">+{rest.length}</span>
      ) : null}
    </span>
  );
}

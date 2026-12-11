import type { Dictionary } from "@/i18n/dictionaries/types";
import type { AssetDetail } from "@/lib/assets";

type AssetCopy = Dictionary["assetsPage"];

/**
 * Inline preview of one stored asset.
 *
 * The `src` is the download route, not a derived variant: phase 4E has not
 * generated thumbnails, and pointing an `<img>` at the original keeps the preview
 * honest about what it is showing. The browser's cookie is sent with the request,
 * which is the same session check the API route applies.
 *
 * Rendering is decided from the stored MIME type. A format the browser cannot
 * display gets the explicit "not previewable" line instead of a broken-image icon,
 * because that is a real property of the file rather than a failure to load.
 */
export function AssetPreview({
  detail,
  canPreviewBytes,
  labels,
}: {
  detail: AssetDetail;
  canPreviewBytes: boolean;
  labels: AssetCopy;
}) {
  const original = detail.files.find((file) => file.kind === "original");
  const mime = original?.mimeType ?? "";

  if (!canPreviewBytes || !original) {
    return (
      <section className="border-border bg-card rounded-(--radius-card) border p-5">
        <p className="text-muted-foreground text-sm">{labels.preview.missing}</p>
      </section>
    );
  }

  const url = `/api/v1/assets/${detail.assetId}/file`;

  if (mime.startsWith("image/")) {
    return (
      <figure className="border-border bg-card rounded-(--radius-card) border p-3">
        <figcaption className="text-muted-foreground mb-2 text-sm">
          {labels.preview.image}
        </figcaption>
        {/* eslint-disable-next-line @next/next/no-img-element -- the bytes come from an
            authenticated route, not a public host; next/image would add an optimiser
            endpoint that has no session. */}
        <img src={url} alt={detail.name} className="max-h-96 w-auto rounded object-contain" />
      </figure>
    );
  }

  if (mime.startsWith("video/")) {
    return (
      <figure className="border-border bg-card rounded-(--radius-card) border p-3">
        <figcaption className="text-muted-foreground mb-2 text-sm">
          {labels.preview.video}
        </figcaption>
        <video src={url} controls preload="metadata" className="max-h-96 w-full rounded" />
      </figure>
    );
  }

  return (
    <section className="border-border bg-card rounded-(--radius-card) border p-5">
      <p className="text-muted-foreground text-sm">{labels.preview.notPreviewable}</p>
    </section>
  );
}

import {
  Feedback,
  SectionCard,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import type { Dictionary } from "@/i18n/dictionaries/types";
import { getI18n } from "@/i18n/requestLocale";
import { can } from "@/lib/rbac";
import { requirePageUser } from "@/lib/requestAuth";
import {
  describeSource,
  readSmtpSettings,
  readTestResult,
  SMTP_SECURITY_OPTIONS,
  type SmtpSource,
} from "@/lib/smtpSettings";
import { sendTestEmailAction, saveSmtpSettingsAction } from "./actions";

export const dynamic = "force-dynamic";

/**
 * Outbound mail configuration (3D).
 *
 * Super-admin only. `settings.integrations.edit` is held by no other role, so the
 * whole page is refused rather than rendered with disabled controls: unlike the
 * profile page, where a disabled field shows an account what exists, here the
 * contents are an operator's mail credentials and there is nothing to be gained by
 * showing a `read_only` account that the feature exists.
 *
 * The app password is **write-only**. Every read path — this page included — reports
 * only whether one is stored. That is not a UI convenience: a field that renders the
 * secret would put it in the HTML, in the browser's memory and in anything that
 * screenshots the page.
 */
export default async function IntegrationsPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string; done?: string }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const t = dict.settings.integrations;
  const params = await searchParams;

  const mayEdit = await can(user.actor, "settings.integrations.edit");
  if (!mayEdit) {
    return (
      <>
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        </header>
        <p
          className="border-border bg-card mt-5 rounded-(--radius-card) border p-5 text-sm"
          role="alert"
        >
          {dict.notices.forbidden}
        </p>
      </>
    );
  }

  const settings = readSmtpSettings();
  const source = describeSource();
  const lastTest = readTestResult();

  const securityOptions = SMTP_SECURITY_OPTIONS.map((value) => ({
    value,
    label: t.securityValues[value],
  }));

  return (
    <>
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{t.subtitle}</p>
      </header>

      <div className="mt-5 space-y-4">
        <Feedback dict={dict} notice={params.notice} done={params.done} />

        <SourceNotice source={source} t={t} />

        {lastTest ? <LastTest result={lastTest} t={t} /> : null}

        <SectionCard title={t.smtpTitle} body={t.smtpSubtitle}>
          <form action={saveSmtpSettingsAction} className="space-y-4">
            <TextField
              name="host"
              label={t.host}
              value={settings?.host ?? ""}
              hint={t.hostHint}
              machine
              autoComplete="off"
              required
            />
            <TextField
              name="port"
              label={t.port}
              type="number"
              value={String(settings?.port ?? 587)}
              machine
              autoComplete="off"
              required
            />
            <SelectField
              name="security"
              label={t.security}
              value={settings?.security ?? "starttls"}
              options={securityOptions}
            />
            <TextField
              name="user"
              label={t.user}
              value={settings?.user ?? ""}
              hint={t.userHint}
              machine
              autoComplete="off"
              required
            />
            <TextField
              name="password"
              label={t.password}
              type="password"
              hint={settings?.hasPassword ? `${t.passwordHint} ${t.passwordSet}` : t.passwordHint}
              autoComplete="new-password"
              /* Not `required`: a blank field means the stored password is kept. */
            />
            <TextField
              name="from"
              label={t.from}
              type="email"
              value={settings?.from ?? ""}
              machine
              autoComplete="off"
              required
            />
            <TextField
              name="fromName"
              label={t.fromName}
              value={settings?.fromName ?? ""}
              autoComplete="off"
              required
            />
            <SubmitButton label={t.save} />
          </form>
        </SectionCard>

        <SectionCard title={t.testTitle} body={t.testUsesStored}>
          <form action={sendTestEmailAction} className="space-y-4">
            <TextField
              name="testTo"
              label={t.testTo}
              type="email"
              machine
              required
              autoComplete="off"
              placeholder={settings?.from ?? ""}
            />
            <TextAreaField
              name="message"
              label={t.message}
              hint={t.messageHint}
              rows={4}
              maxLength={2000}
            />
            <SubmitButton label={t.testSubmit} variant="secondary" />
          </form>
        </SectionCard>
      </div>
    </>
  );
}

/**
 * Says where the effective configuration came from.
 *
 * Worth a line of its own because the database now outranks the environment: an
 * operator who edits `.env` while a saved configuration exists would otherwise see
 * a change take no effect and have no way to see why.
 */
function SourceNotice({
  source,
  t,
}: {
  source: SmtpSource;
  t: Dictionary["settings"]["integrations"];
}) {
  const label =
    source === "database"
      ? t.sourceDatabase
      : source === "environment"
        ? t.sourceEnvironment
        : t.sourceNone;
  return (
    <p className="border-border bg-card flex flex-wrap items-baseline gap-x-2 rounded-(--radius-card) border px-4 py-3 text-sm">
      <span className="text-muted-foreground">{t.sourceLabel}</span>
      <span className="font-medium">{label}</span>
    </p>
  );
}

function LastTest({
  result,
  t,
}: {
  result: NonNullable<ReturnType<typeof readTestResult>>;
  t: Dictionary["settings"]["integrations"];
}) {
  return (
    <div
      className={`rounded-(--radius-card) border px-4 py-3 text-sm ${
        result.ok ? "border-success bg-success/10" : "border-destructive bg-destructive/10"
      }`}
      role="status"
    >
      <span className="text-muted-foreground me-2">{t.lastTest}</span>
      <span className="font-medium">{result.ok ? t.lastTestOk : t.lastTestFailed}</span>
      <span className="text-muted-foreground mx-2">·</span>
      <span className="ltr-island font-mono text-xs" dir="ltr">
        {result.recipient}
      </span>
      {result.error ? (
        <p className="text-destructive ltr-island mt-1 font-mono text-xs break-all" dir="ltr">
          {result.error}
        </p>
      ) : null}
    </div>
  );
}

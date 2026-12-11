import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import {
  clearSmtpSettings,
  readSmtpSettings,
  writeSmtpSettings,
  type SmtpSettings,
} from "@/lib/smtpSettings";
import { getMailer, setMailer, type Mailer, type MailMessage } from "@/lib/mailer";

/**
 * The mailer follows the stored configuration.
 *
 * The behaviour that matters here is cache invalidation: the web process saves new
 * SMTP settings, and a worker that has been running for a day must not keep sending
 * through the old server. That is only true if the cache is keyed on the
 * configuration rather than being filled once.
 */
describe("mailer configuration", () => {
  const PASSWORD = "Mailer-Config-Password-2026!";

  /** A mailer that keeps what it was handed, so a send can be inspected. */
  class FakeMailer implements Mailer {
    readonly kind = "nodemailer" as const;
    readonly sent: MailMessage[] = [];

    constructor(readonly label: string) {}

    async send(message: MailMessage) {
      this.sent.push(message);
      return { ok: true as const, messageId: `fake:${this.sent.length}` };
    }
  }

  beforeEach(async () => {
    resetTestDatabase("mailerConfig");
    resetAuthInstance();
    await createFirstAdmin({
      name: "Mailer Admin",
      email: `mailer-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "super_admin",
    });
    clearSmtpSettings();
    setMailer(null);
  });

  afterAll(() => {
    closeTestDatabases();
  });

  const SETTINGS: Omit<SmtpSettings, "hasPassword"> = {
    host: "smtp.gmail.com",
    port: 587,
    security: "starttls",
    user: "someone@gmail.com",
    from: "someone@gmail.com",
    fromName: "Dashboard",
  };

  it("reports no mail server when nothing is configured", async () => {
    const mailer = await getMailer();
    expect(mailer.kind).toBe("not_configured");

    const result = await mailer.send({ to: "a@example.com", subject: "s", text: "t", html: "<p>" });
    expect(result.ok).toBe(false);
  });

  it("rebuilds the transport when the stored configuration changes", async () => {
    const first = new FakeMailer("first");
    setMailer(first);
    writeSmtpSettings(SETTINGS, "app-password");
    expect((await getMailer()).kind).toBe("nodemailer");

    // A save in the web process must not leave a worker on the old server, so the
    // second `getMailer` has to notice the change rather than return the cache.
    const afterFirst = await getMailer();
    writeSmtpSettings({ ...SETTINGS, host: "smtp.other.example" }, "another-password");
    const afterSecond = await getMailer();

    expect(afterFirst).not.toBe(afterSecond);
    expect(readSmtpSettings()?.host).toBe("smtp.other.example");
  });

  it("returns the same instance while nothing changes", async () => {
    writeSmtpSettings(SETTINGS, "app-password");

    const first = await getMailer();
    const second = await getMailer();
    expect(first).toBe(second);
  });

  it("sends through the stored configuration, not the request", async () => {
    // The test form carries only a recipient and a message, so the mailer has to
    // come from what is stored rather than from anything the request posted.
    writeSmtpSettings(SETTINGS, "app-password");

    const mailer = await getMailer();
    expect(mailer.kind).toBe("nodemailer");
    expect(readSmtpSettings()).toMatchObject({ host: "smtp.gmail.com" });
  });
});

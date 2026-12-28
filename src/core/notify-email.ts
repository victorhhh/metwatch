// ---------------------------------------------------------------------------
// Email alerts over SMTP.
//
// The same alerts the webhooks carry, sent to a mailbox — useful where a chat
// integration is not an option. Nodemailer is imported lazily so the CLI and
// the dashboards never pay for it unless email is configured.
//
// SECURITY: the SMTP password lives in metwatch.config.json like the other
// credentials. It is never logged, never returned by the API and never put in
// an error message: failures report the host and the server's reply only.
// ---------------------------------------------------------------------------

import type { Transporter } from 'nodemailer';
import type { AlertEmailConfig } from '../types/config.types.ts';
import type { Alert } from './monitor.ts';

export interface EmailNotifier {
  send:  (alert: Alert) => Promise<void>;
  close: () => void;
}

/** Subject and body of an alert email. Exported for tests. */
export function emailMessage(alert: Alert): { subject: string; text: string } {
  const kind = alert.kind === 'restart-loop' ? 'crash loop' : alert.kind;
  return {
    subject: `[MetWatch] ${alert.host}: ${kind} — ${alert.process}`,
    text: [
      alert.message,
      '',
      `Host:    ${alert.host}`,
      `Process: ${alert.process}`,
      `Kind:    ${kind}`,
      `Time:    ${new Date(alert.at).toISOString()}`,
    ].join('\n'),
  };
}

/** What went wrong, with no credentials in it. */
function safeError(host: string, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  // Nodemailer puts the URL (with user:password) in some messages.
  const clean = message.replace(/smtps?:\/\/\S+/gi, '<smtp url>');
  return new Error(`email via ${host}: ${clean}`);
}

export function createEmailNotifier(config: AlertEmailConfig): EmailNotifier {
  let transport: Transporter | null = null;

  async function transporter(): Promise<Transporter> {
    if (transport) return transport;
    const { createTransport } = await import('nodemailer');
    transport = createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      ...(config.user ? { auth: { user: config.user, pass: config.pass ?? '' } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    return transport;
  }

  return {
    async send(alert) {
      const { subject, text } = emailMessage(alert);
      try {
        const mailer = await transporter();
        await mailer.sendMail({ from: config.from, to: config.to.join(', '), subject, text });
      } catch (err) {
        throw safeError(config.host, err);
      }
    },
    close() {
      transport?.close();
      transport = null;
    },
  };
}

import nodemailer from 'nodemailer';

export interface MailMessage { to: string | string[]; subject: string; text: string }
export interface Mailer { send(message: MailMessage): Promise<void> }

/** Builds an SMTP mailer from TRACESPIDER_SMTP_* variables; returns undefined when SMTP is not configured. */
export function createMailerFromEnv(env: NodeJS.ProcessEnv = process.env): Mailer | undefined {
  const host = env.TRACESPIDER_SMTP_HOST;
  if (!host) return undefined;
  const from = env.TRACESPIDER_SMTP_FROM;
  if (!from) throw new Error('TRACESPIDER_SMTP_FROM is required when TRACESPIDER_SMTP_HOST is set, e.g. "TraceSpider <alerts@example.com>"');
  const port = Number(env.TRACESPIDER_SMTP_PORT ?? 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TRACESPIDER_SMTP_PORT must be a valid port');
  const secure = env.TRACESPIDER_SMTP_SECURE ? env.TRACESPIDER_SMTP_SECURE === 'true' : port === 465;
  const transport = nodemailer.createTransport({
    host, port, secure,
    // Refuse to send credentials or alert contents over an unencrypted connection unless explicitly allowed.
    requireTLS: !secure && env.TRACESPIDER_SMTP_REQUIRE_TLS !== 'false',
    auth: env.TRACESPIDER_SMTP_USER ? { user: env.TRACESPIDER_SMTP_USER, pass: env.TRACESPIDER_SMTP_PASSWORD ?? '' } : undefined,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  return {
    async send(message) {
      await transport.sendMail({ from, to: message.to, subject: headerSafe(message.subject), text: message.text });
    },
  };
}

/** Collapses control characters so untrusted text (e.g. error messages) cannot break out of a header. */
export function headerSafe(value: string, max = 180): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

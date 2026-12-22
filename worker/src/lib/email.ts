/**
 * Optional outgoing email through Resend's HTTP API (free tier, no SMTP). Off until both the secret
 * RESEND_API_KEY and the var MAIL_FROM are set; callers then fall back to showing a link to copy.
 */
import type { Env } from '../env';

type MailEnv = Pick<Env, 'RESEND_API_KEY' | 'MAIL_FROM'>;

export const mailReady = (env: MailEnv): boolean => !!(env.RESEND_API_KEY && env.MAIL_FROM);

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface Mail {
  to: string;
  subject: string;
  /** Paragraphs, then one button. */
  lines: string[];
  action: { label: string; url: string };
  footer: string;
}

/** Sends one message; false when email is off or the provider refused (never throws). */
export async function sendMail(env: MailEnv, m: Mail): Promise<boolean> {
  if (!mailReady(env)) return false;
  const text = [...m.lines, `${m.action.label}: ${m.action.url}`, m.footer].join('\n\n');
  const html = `<!doctype html><meta charset="utf-8"><div style="font:16px/1.6 system-ui,sans-serif;color:#1e293b;max-width:32rem;margin:auto;padding:24px">${m.lines
    .map((l) => `<p>${esc(l)}</p>`)
    .join(
      '',
    )}<p><a href="${esc(m.action.url)}" style="display:inline-block;padding:10px 20px;border-radius:6px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600">${esc(m.action.label)}</a></p><p style="font-size:13px;color:#64748b">${esc(m.footer)}</p></div>`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [m.to], subject: m.subject, text, html }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error('email not sent', res.status, (await res.text()).slice(0, 300));
    else await res.body?.cancel();
    return res.ok;
  } catch (e) {
    console.error('email not sent', (e as Error).message);
    return false;
  }
}

export const inviteMail = (to: string, site: string | null, role: string | null, url: string): Mail => ({
  to,
  subject: site ? `You are invited to ${site}` : 'Your masterPress invitation',
  lines: [
    site
      ? `You have been invited to work on ${site}${role ? ` as ${role}` : ''}.`
      : 'You have been invited to masterPress.',
    'Open the link to accept. It works once and expires in 7 days.',
  ],
  action: { label: 'Accept the invitation', url },
  footer: 'If you did not expect this, you can ignore this email.',
});

export const resetMail = (to: string, url: string): Mail => ({
  to,
  subject: 'Set a new masterPress password',
  lines: ['Someone asked to reset the password of this account.', 'The link works once, for one hour.'],
  action: { label: 'Set a new password', url },
  footer: 'If it was not you, ignore this email: nothing has changed.',
});

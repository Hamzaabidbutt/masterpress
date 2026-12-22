/** Site-wide settings that are not theme or SEO: code (analytics, ads) and discussion (comments). */
import * as z from 'zod';

/** Settings key "code". Runs on every public page, so only site admins may change it. */
export const SiteCode = z.object({
  /** Google Analytics 4 measurement id. */
  ga4: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(G-[A-Z0-9]{4,20})?$/, 'Looks like G-XXXXXXXXXX')
    .default(''),
  /** Google Tag Manager container id. */
  gtm: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(GTM-[A-Z0-9]{4,12})?$/, 'Looks like GTM-XXXXXXX')
    .default(''),
  /** AdSense publisher id: loads Auto ads and answers /ads.txt when that is empty. */
  adsense: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(ca-pub-\d{10,20})?$/, 'Looks like ca-pub-1234567890123456')
    .default(''),
  /** HTML printed before </head> and before </body> on every page. */
  head: z.string().max(30_000).default(''),
  body: z.string().max(30_000).default(''),
  adsTxt: z.string().max(100_000).default(''),
  /** Let scripts and iframes inside HTML blocks run (calculators, embeds). */
  contentScripts: z.boolean().default(false),
});
export type SiteCode = z.infer<typeof SiteCode>;

/** True when pages need the policy that lets scripts run. */
export const codeActive = (c: SiteCode): boolean =>
  !!(c.ga4 || c.gtm || c.adsense || c.head.trim() || c.body.trim() || c.contentScripts);

/** Settings key "discussion". */
export const Discussion = z.object({
  enabled: z.boolean().default(false),
  /** Which new comments wait for approval: all of them, only those with links, or none. */
  moderation: z.enum(['all', 'links', 'none']).default('all'),
  /** Close the form this many days after publishing (0 = never). */
  closeAfterDays: z.number().int().min(0).max(3650).default(0),
});
export type Discussion = z.infer<typeof Discussion>;

export const parseSiteCode = (v: unknown): SiteCode => {
  const r = SiteCode.safeParse(v ?? {});
  return r.success ? r.data : SiteCode.parse({});
};
export const parseDiscussion = (v: unknown): Discussion => {
  const r = Discussion.safeParse(v ?? {});
  return r.success ? r.data : Discussion.parse({});
};

export const COMMENT_LIMITS = { name: 80, email: 254, url: 300, body: 5000 } as const;

export function commentsOpen(
  d: { enabled: boolean; closeAfterDays: number },
  post: { commentStatus: string; publishedAt: number | null },
  now: number,
): boolean {
  if (!d.enabled || post.commentStatus !== 'open') return false;
  return !d.closeAfterDays || !post.publishedAt || now - post.publishedAt < d.closeAfterDays * 86400;
}

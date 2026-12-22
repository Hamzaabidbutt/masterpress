export interface Env {
  /** Control DB + content of sites whose shard is "DB". */
  DB: D1Database;
  /** Static config only: host:<hostname>, site:<id>. Never written on page views or publishes. */
  CONFIG: KVNamespace;
  /** Private: pre-rendered HTML, sitemaps, feeds, backups. */
  STORE: R2Bucket;
  /** Public via MEDIA_HOST custom domain. */
  MEDIA: R2Bucket;
  FANOUT: Queue<FanoutMessage>;
  ASSETS: Fetcher;

  ADMIN_HOST: string;
  MEDIA_HOST: string;
  ENVIRONMENT: 'development' | 'test' | 'production';
  SCHEDULE_CRON: string;
  NIGHTLY_CRON: string;

  /** `wrangler secret put SESSION_SECRET` — HMAC key for signed short-lived cookies (WebAuthn challenges). */
  SESSION_SECRET: string;
  /**
   * Optional `wrangler secret put PASSWORD_PEPPER` (32+ chars): keys the password hashes. Defaults to
   * SESSION_SECRET; set it if you want to rotate SESSION_SECRET without invalidating every password.
   */
  PASSWORD_PEPPER?: string;
  /** PBKDF2 iterations for new password hashes (default 20000: sized for the free plan's 10 ms CPU). */
  PASSWORD_ITERATIONS?: string;
  /** Optional: analytics (usage page), custom-domain automation, WAF rules. */
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** This Worker's name, when it was renamed in wrangler.jsonc (default "masterpress"). */
  WORKER_NAME?: string;
  /** Optional email (lib/email.ts): `wrangler secret put RESEND_API_KEY` + var MAIL_FROM ("Name <no-reply@example.com>"). */
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** Optional Cloudflare Access in front of the admin host. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Optional AI helper (Workers AI). Absent: the helper is off. */
  AI?: Ai;
  /** Workers AI model for the helper (default in api/ai.ts). */
  AI_MODEL?: string;
  /** Suggestions per UTC day across the whole installation (default 50). */
  AI_DAILY_LIMIT?: string;
}

/** Extra shards are bound as DB_2..DB_10 (free plan: 10 databases per account). */
export type ShardName = 'DB' | `DB_${number}`;

export type FanoutMessage =
  | { kind: 'render-post'; siteId: number; postId: number }
  | { kind: 'sitemap'; siteId: number; part: string }
  | { kind: 'feed'; siteId: number; scope: string }
  | { kind: 'indexnow'; siteId: number }
  | { kind: 'llms'; siteId: number };

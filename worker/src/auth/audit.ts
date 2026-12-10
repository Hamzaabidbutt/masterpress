import { clock } from '../lib/time';

export interface AuditEntry {
  siteId?: number | null;
  userId?: number | null;
  action: string;
  entityType?: string;
  entityId?: string | number;
  meta?: Record<string, unknown>;
  ipHash?: string | null;
}

export function auditStatement(db: D1Database | D1DatabaseSession, e: AuditEntry) {
  return db
    .prepare(
      'INSERT INTO audit_log (site_id, user_id, action, entity_type, entity_id, meta, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      e.siteId ?? null,
      e.userId ?? null,
      e.action,
      e.entityType ?? null,
      e.entityId === undefined ? null : String(e.entityId),
      e.meta ? JSON.stringify(e.meta) : null,
      e.ipHash ?? null,
      clock.now(),
    );
}

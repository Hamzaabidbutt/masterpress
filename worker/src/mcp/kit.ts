/** Shared pieces of the MCP tool definitions. */
import * as z from 'zod';
import type { Scope } from '../oauth/config';

/** Calls the admin API as the connection's user. Throws ApiError on a non-2xx answer. */
export type ApiCall = <T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts?: { site?: number; body?: unknown; query?: Record<string, string | number | undefined> },
) => Promise<T>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A tool's answer: a JSON object (sent as text and as structuredContent), plus optional notes. */
export interface ToolOutput {
  data: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  input: z.ZodObject;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
  run(api: ApiCall, args: never): Promise<Record<string, unknown>>;
}

export const site = z.number().int().positive().describe('Site id, from list_sites');
export const def = <S extends z.ZodObject>(
  d: Omit<ToolDef, 'run' | 'input'> & {
    input: S;
    run: (api: ApiCall, args: z.infer<S>) => Promise<Record<string, unknown>>;
  },
): ToolDef => d as unknown as ToolDef;

export const read = { readOnlyHint: true, openWorldHint: false } as const;

/** Annotations of a tool that changes something. */
export const change = (o: { destructive?: boolean; idempotent?: boolean } = {}) => ({
  readOnlyHint: false,
  destructiveHint: !!o.destructive,
  idempotentHint: !!o.idempotent,
  openWorldHint: false,
});

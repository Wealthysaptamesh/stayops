import { signInPath, signInRedirectAllowed } from './sign-in-path';

export interface FieldIssue {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: FieldIssue[] = [],
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init?.method ?? (init?.body !== undefined ? 'POST' : 'GET'),
      headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Cannot reach StayOps. Check your connection and try again. Nothing was saved.');
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const error = (data as { error?: { code?: string; message?: string; fields?: FieldIssue[]; details?: unknown } } | null)?.error;
    if (res.status === 401 && typeof window !== 'undefined' && !path.startsWith('/auth/') && signInRedirectAllowed()) window.location.assign(signInPath(window.location));
    throw new ApiError(res.status, error?.code ?? 'error', error?.message ?? 'Something went wrong. Please try again.', error?.fields ?? [], error?.details);
  }
  return data as T;
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.');

export const fieldError = (e: unknown, path: string) => (e instanceof ApiError ? e.fields.find((f) => f.path === path)?.message : undefined);

export function newKey(): string {
  return crypto.randomUUID();
}

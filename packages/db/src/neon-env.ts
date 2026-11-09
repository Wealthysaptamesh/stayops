/**
 * Neon's `neon env pull` writes its owner role twice: `DATABASE_URL` through the pooler and `DATABASE_URL_UNPOOLED`
 * direct. StayOps keeps two roles apart. Migrations and the seed run as the owner over the direct address. The API and
 * worker run as `stayops_app`, which cannot bypass row security, over the pooled address. This maps one to the other.
 * The owner's address is never reused for the runtime, and no value appears in an error.
 */
export interface NeonEnv {
  DATABASE_URL?: string;
  DATABASE_URL_UNPOOLED?: string;
}

export interface AppDatabaseEnv {
  DATABASE_ADMIN_URL: string;
  DATABASE_URL: string;
  STAYOPS_APP_DB_PASSWORD: string;
}

const MIN_PASSWORD_LENGTH = 32;

function parse(name: string, value: string | undefined): URL {
  if (!value) throw new Error(`${name} is missing. Run neon env pull first`);
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} is not a valid connection address`);
  }
}

/** node-postgres treats sslmode=require as verify-full today. Saying so keeps that meaning when its default changes. */
function verifyFully(url: URL): URL {
  url.searchParams.set('sslmode', 'verify-full');
  return url;
}

export function appEnvFromNeon(neon: NeonEnv, appPassword: string): AppDatabaseEnv {
  const direct = parse('DATABASE_URL_UNPOOLED', neon.DATABASE_URL_UNPOOLED);
  const pooled = parse('DATABASE_URL', neon.DATABASE_URL);
  if (appPassword.length < MIN_PASSWORD_LENGTH) throw new Error(`The stayops_app password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  const runtime = new URL(pooled.toString());
  runtime.username = 'stayops_app';
  runtime.password = encodeURIComponent(appPassword);
  return { DATABASE_ADMIN_URL: verifyFully(direct).toString(), DATABASE_URL: verifyFully(runtime).toString(), STAYOPS_APP_DB_PASSWORD: appPassword };
}

/** Sets the given keys in env-file text, in place where they exist and appended where they do not. Other lines stay. */
export function mergeEnvText(text: string, values: Record<string, string>): string {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const pending = new Map(Object.entries(values));
  const merged = lines.map((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (!key || !pending.has(key)) return line;
    const value = pending.get(key) as string;
    pending.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of pending) merged.push(`${key}=${value}`);
  return `${merged.join('\n')}\n`;
}

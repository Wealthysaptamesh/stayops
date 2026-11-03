import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RETIRED_SECRET_HASHES } from '../src/secrets';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
/** Tracked files, and new files about to be added. Ignored files such as .env are left out by git itself. */
const files = git('ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter((f) => f && f !== 'package-lock.json' && !f.startsWith('packages/db/migrations/meta/'));

const textOf = (file: string) => {
  try {
    const full = path.join(root, file);
    if (statSync(full).size > 2_000_000) return '';
    return readFileSync(full, 'utf8');
  } catch {
    return '';
  }
};

describe('credentials in the repository', () => {
  it('keeps .env out of git', () => {
    expect(git('check-ignore', '.env').trim()).toBe('.env');
    expect(files).not.toContain('.env');
    expect(git('ls-files', '.env').trim()).toBe('');
  });

  it('keeps database dumps, keys and generated agent notes out of git', () => {
    expect(files.filter((f) => /\.(dump|pgdump|backup|bak|pem|key|p12|pfx)$/i.test(f))).toEqual([]);
    expect(git('check-ignore', 'any/backup.dump', 'server.key', 'AGENTS.md', 'apps/hotel-web/AGENTS.md').trim().split(/\r?\n/)).toHaveLength(4);
    expect(files).not.toContain('AGENTS.md');
    expect(files).not.toContain('apps/hotel-web/AGENTS.md');
    expect(git('check-ignore', 'DIAMOND_LIVING_DELIVERABLES/x.pdf').trim()).toBe('DIAMOND_LIVING_DELIVERABLES/x.pdf');
  });

  it('holds no retired secret in any file', () => {
    const found: string[] = [];
    for (const file of files) {
      for (const token of textOf(file).split(/[^A-Za-z0-9_\-.]+/)) {
        if (token.length >= 8 && RETIRED_SECRET_HASHES.includes(createHash('sha256').update(token).digest('hex'))) found.push(file);
      }
    }
    expect(found).toEqual([]);
  });

  it('holds no connection address with a real password', () => {
    // Placeholders, and the two deliberately fake values the tests of these checks use.
    const allowed = /:(REPLACE_ME|short|hunter2hunter2)@/;
    const found: string[] = [];
    for (const file of files) {
      for (const match of textOf(file).matchAll(/\b(postgres|postgresql|redis|rediss|mysql|mongodb):\/\/[^\s'"`/@]*:[^\s'"`/@]+@/g)) {
        if (!allowed.test(match[0]) && !match[0].includes('${')) found.push(file);
      }
    }
    expect(found).toEqual([]);
  });

  it('holds no provider key or private key', () => {
    const pattern = /(AKIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{10,}|rzp_live_[0-9a-zA-Z]+|ghp_[0-9a-zA-Z]{20,}|xox[baprs]-[0-9a-zA-Z-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
    expect(files.filter((file) => file !== 'packages/services/test/no-secrets-in-tree.test.ts' && pattern.test(textOf(file)))).toEqual([]);
  });

  it('gives the template placeholders and nothing else', () => {
    const lines = textOf('.env.example').split(/\r?\n/).filter((l) => /^[A-Z_]*(PASSWORD|SECRET|_URL)=/.test(l) && /(PASSWORD|SECRET|DATABASE|REDIS)/.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(7);
    for (const line of lines) expect(line, line.split('=')[0]).toContain('REPLACE_ME');
  });

  it('reads the database password from the environment in compose', () => {
    const compose = textOf('docker-compose.yml');
    expect(compose).toMatch(/POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?/);
    expect(compose).toMatch(/--requirepass", "\$\{REDIS_PASSWORD:\?/);
    expect(compose).toContain('127.0.0.1:54329:5432');
    expect(compose).toContain('127.0.0.1:63790:6379');
  });
});

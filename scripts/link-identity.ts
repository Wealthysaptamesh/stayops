// Links a person at the identity provider to a StayOps user. A sign-in with no link is refused, so this is how access starts.
//   npm run auth:link -- --email person@hotel.example --issuer https://id.example.com --subject <sub claim>
// Runs as the database owner from DATABASE_ADMIN_URL. It creates no account and no password, and prints no secret.
import pg from 'pg';

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is required');
const email = argument('email');
const subject = `oidc|${argument('issuer')}|${argument('subject')}`;

const client = new pg.Client({ connectionString: adminUrl });
await client.connect();
try {
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM user_identities WHERE lower(email) = lower($1)`, [email]);
  if (rows.length !== 1) throw new Error(`Expected one user with that email, found ${rows.length}. Nothing was changed.`);
  await client.query(`UPDATE user_identities SET external_subject = $1 WHERE id = $2`, [subject, rows[0]?.id]);
  console.log(`Linked user ${rows[0]?.id} to the identity provider. Existing sessions are unaffected.`);
} finally {
  await client.end();
}

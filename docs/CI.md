# Continuous integration

`.github/workflows/ci.yml` runs on every push to `main`, on every pull request, and by hand from the Actions tab. Each job gets a fresh GitHub-hosted runner, which is discarded afterwards.

| Job | What it runs |
|---|---|
| TypeScript, ESLint and audit | `npm ci`, `npm run typecheck`, `npm run lint`, and `npm audit --omit=dev --audit-level=high` |
| Unit and integration tests | Postgres and Redis from `docker-compose.yml`, then `npm test`. It creates, migrates and seeds its own `stayops_test` database, and runs the restore drill and the row security tests under a plain owner |
| Production builds | Both web apps with `STAYOPS_HTTPS=true`, then a check that no demo account reached a browser file |
| Production install | Migrates a disposable database, reinstalls with `npm ci --omit=dev`, compiles the API as the container does (`npm run build -w @stayops/api`), then starts the API and worker with `start:production` and settings in the environment. Checks OIDC sign-in mode, no account picker, no payment simulator, and HSTS. The identity provider's address is a reserved name and is never contacted |
| Browser tests | Postgres and Redis, `db:reset` and `db:seed`, the API, worker and both web apps in development mode, then Playwright on Chromium, desktop and phone. The API and worker use Redis here |
| Secret scan | gitleaks 8.30.1, checked against its published checksum, over every commit |

## What keeps CI away from real systems

- `npm run secrets:init` makes a new `.env` with random values on each runner. CI uses no repository secret, variable or environment, and its token can only read the repository.
- `scripts/ci/check-env.mjs` stops the job unless every address names the runner's own Postgres or Redis on `localhost`, each with the password made for that run. It also stops the job if a connection address is set in the job environment, where it would override `.env`, or if anything other than simulated identity and the labelled payment simulator is configured. It masks every value in the log.
- Postgres and Redis listen on the runner's loopback only.
- Passing the simulators certifies no real identity provider or payment gateway.
- Every action is pinned to a full commit SHA. Dependabot proposes updates as pull requests.

## Not covered

- Browser tests against production builds. The account picker the tests sign in with exists only in development.
- Any real provider, staging environment, deployment, or browser other than Chromium.
- Playwright retries a failed test once. A test that passes only on its retry is reported as flaky.

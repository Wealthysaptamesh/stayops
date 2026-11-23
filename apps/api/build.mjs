// Compiles the API once, at build time, into dist/main.js, so production runs plain JavaScript instead of compiling
// TypeScript with tsx on every cold start (that compile was most of the API's CPU on Vercel; see
// docs/production/BACKGROUND_JOBS.md). The workspace packages (@stayops/*) export TypeScript, so they are bundled in;
// every other package stays an ordinary import from node_modules. Decorators compile as tsx compiled them: legacy
// experimental decorators without emitted metadata, which is why the API injects with explicit @Inject().
import { build } from 'esbuild';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

/** Bundle the workspace's own TypeScript; leave third-party packages to Node. */
const workspaceOnly = {
  name: 'workspace-only',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith('@stayops/') ? undefined : { path: args.path, external: true }));
  },
};

await build({
  absWorkingDir: here,
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  tsconfig: 'tsconfig.json',
  sourcemap: 'linked',
  legalComments: 'none',
  logLevel: 'warning',
  plugins: [workspaceOnly],
});
process.stdout.write('Built apps/api/dist/main.js\n');

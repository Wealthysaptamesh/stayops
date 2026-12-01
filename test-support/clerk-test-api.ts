import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * LOCAL TEST FAKE OF CLERK'S BACKEND API. NOT CLERK. It answers GET /v1/users/:id with whether that user has a second
 * factor turned on, so the sign-in code can be exercised without a Clerk account. Passing against it is not
 * certification against Clerk. It listens on loopback only and is never part of a running application.
 */
export interface ClerkTestApi {
  url: string;
  secretKey: string;
  /** Users the fake knows, by Clerk user id. Anyone else gets 404, as Clerk does. */
  users: Map<string, { twoFactorEnabled: boolean }>;
  /** Set to make every request fail with this status, as an outage would. */
  failWith: number | null;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

export async function startClerkTestApi(): Promise<ClerkTestApi> {
  const state: Omit<ClerkTestApi, 'url' | 'close'> = { secretKey: 'sk_test_local_fake_only', users: new Map(), failWith: null, requests: [] };
  const server: Server = createServer((req, res) => {
    state.requests.push({ path: req.url ?? '', authorization: req.headers.authorization });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (state.failWith) return json(state.failWith, { errors: [{ code: 'internal' }] });
    if (req.headers.authorization !== `Bearer ${state.secretKey}`) return json(401, { errors: [{ code: 'authentication_invalid' }] });
    const match = /^\/v1\/users\/([^/?]+)$/.exec(req.url ?? '');
    const user = match ? state.users.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !user) return json(404, { errors: [{ code: 'resource_not_found' }] });
    return json(200, { id: decodeURIComponent(match[1]!), object: 'user', two_factor_enabled: user.twoFactorEnabled });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }) as ClerkTestApi;
}

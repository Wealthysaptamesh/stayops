/**
 * Headers for a server-side call to the API. The site host comes from this server's own request, never from the page.
 * On Vercel the API sits behind Deployment Protection, so its bypass secret is added here, on server-to-server calls
 * only. It lives in a server environment variable, is never sent to a browser and is never logged.
 */
export function upstreamHeaders(host: string, forwardedFor: string | null): Record<string, string> {
  const bypass = process.env.STAYOPS_API_BYPASS_SECRET;
  return {
    'X-Site-Host': host,
    ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}),
    ...(bypass ? { 'x-vercel-protection-bypass': bypass } : {}),
  };
}

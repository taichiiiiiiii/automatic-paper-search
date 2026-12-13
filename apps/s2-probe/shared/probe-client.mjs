// Authenticated client for the probe Worker. Every call has a hard timeout so
// a hung connection cannot stall the orchestrator. Throwaway (#724).
export const PROBE_TIMEOUT_MS = 30_000;

export function makeProbe({ baseUrl, token, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS }) {
  if (!baseUrl || !token) throw new Error("PROBE_URL and PROBE_TOKEN are required");
  return async (path, method = "GET") => {
    const r = await fetchImpl(new URL(path, baseUrl), {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}

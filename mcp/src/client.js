// Thin client for the Automated TA REST API. The MCP server holds no database access of its own:
// every call carries the student's JWT, so the backend's per-user isolation applies unchanged.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createClient({ baseUrl, token, fetch: doFetch = globalThis.fetch, timeoutMs = 60000 }) {
  if (!token) throw new Error('AUTOMATED_TA_TOKEN is not set: sign in to Automated TA and copy the token.');
  const root = baseUrl.replace(/\/+$/, '');

  async function call(method, path, body) {
    let res;
    try {
      res = await doFetch(`${root}/api${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body && { 'Content-Type': 'application/json' })
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new ApiError(0, `Cannot reach Automated TA at ${root} (${error.message}).`);
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 401 || res.status === 403) {
      throw new ApiError(res.status, 'The Automated TA token is missing, invalid or expired. Sign in again and update AUTOMATED_TA_TOKEN.');
    }
    const detail = data.error?.message ?? data.error ?? data.errors?.map((e) => `${e.path}: ${e.msg}`).join(', ');
    throw new ApiError(res.status, `Automated TA returned ${res.status}${detail ? `: ${detail}` : ''}.`);
  }

  return {
    search: (q, limit) => call('GET', `/search?${new URLSearchParams({ q, limit: String(limit) })}`),
    listDocuments: () => call('GET', '/files'),
    createSession: (title) => call('POST', '/chat/sessions', { title }),
    sendMessage: (sessionId, content) => call('POST', `/chat/sessions/${encodeURIComponent(sessionId)}/messages`, { content })
  };
}

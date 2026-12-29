import type { Credentials } from "./run.ts";

const baseUrl = "https://api.vercel.com";

// The SDK retries POST (including create and detached commands) on 429, 5xx
// and network failures. AbortError is its documented-by-code bail-out path.
// An unknown outcome must go to reconciliation, not to another paid submission.
const once: typeof fetch = async (input, init) => {
  try {
    if (typeof input !== "string" || new URL(input).origin !== baseUrl) throw Error();
    const response = await fetch(input, { ...init, redirect: "error" });
    if (response.ok) return response;
    await response.body?.cancel();
  } catch {
    // Never propagate provider responses or credential-bearing errors.
  }
  throw new DOMException("Sandbox request not confirmed", "AbortError");
};

export function transport({ token, teamId, projectId }: Credentials) {
  return {
    baseUrl,
    teamId,
    projectId,
    // An explicit provider prevents ambient OIDC refresh, even for a JWT-shaped token.
    getAuthHeaders: () => ({ authorization: `Bearer ${token}` }),
    fetch: once,
  };
}

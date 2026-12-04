// Where a route's API key is kept. The desktop app writes it to the operating system's credential store under the name below, and the service's
// API caller reads it from there when a job starts, so the key never sits in routes.json, the job record, or the service's environment.

/**
 * The secret name for a route's key: `dispatch.` and the route name with `_` written `_u` and `-` written `_d`, so two route names never share a name
 * and the name fits the desktop app's `<provider>.<field>` secret format.
 */
export function routeSecretName(route: string): string {
  return `dispatch.${route.replace(/_/g, '_u').replace(/-/g, '_d')}`;
}

/** The credential's name in the Windows Credential Manager, where the app's secrets are stored as `<name>.augur`. */
export const credentialTarget = (secretName: string): string => `${secretName}.augur`;

export const SECRET_NAME = /^[a-z0-9_-]+\.[A-Za-z0-9_]+$/;

/** Names a route may not set as a plain header: they carry credentials, and a credential belongs in the key store. */
const SECRET_HEADERS = /^(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie|cf-access-client-id|cf-access-client-secret)$/i;

/** Null when `text` is a JSON object of header names to plain string values with no credential header. */
export function headerProblem(text: string): string | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return 'headersJson must be a JSON object'; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'headersJson must be a JSON object';
  for (const [k, val] of Object.entries(v)) {
    if (!/^[A-Za-z0-9-]+$/.test(k) || typeof val !== 'string' || /[\r\n]/.test(val)) return 'headersJson needs plain header names and text values';
    if (SECRET_HEADERS.test(k)) return `headersJson cannot set ${k}. Keep keys in the key store.`;
  }
  return null;
}

/** Option names a profile or an agent route refuses. A profile and a route file never carry a key. */
export const SECRET_OPTION = /^(api_?key|key|token|secret|password)$/i;

/** A string that is itself a key, rather than an option whose name looks like one. */
export function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  return /^(sk|rk|pk|ghp|github_pat|xox[baprs])[-_]/i.test(v) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v);
}

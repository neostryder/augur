import { createHmac, timingSafeEqual } from 'node:crypto';

export const GATEWAY_IDENTITY_HEADER = 'x-openwebui-user-jwt';
export const GATEWAY_MESSAGE_HEADER = 'x-openwebui-message-id';

export function gatewayIdentity(token: string, secret: string, now = Date.now()): { id: string; email: string } | null {
  if (!secret || !/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)) return null;
  const [head, body, signature] = token.split('.') as [string, string, string];
  const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const { alg } = JSON.parse(Buffer.from(head, 'base64url').toString()) as { alg?: unknown };
    const { sub, email, name, role, iss, iat, exp, nbf } = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
    const seconds = now / 1000;
    if (alg !== 'HS256' || iss !== 'open-webui' || typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= seconds) return null;
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat >= exp || (nbf !== undefined && (typeof nbf !== 'number' || !Number.isSafeInteger(nbf) || nbf > seconds))) return null;
    if (typeof sub !== 'string' || !sub || sub.length > 200 || /[\x00-\x1f\x7f]/.test(sub) || typeof email !== 'string' || typeof name !== 'string' || typeof role !== 'string') return null;
    return { id: sub, email };
  } catch { return null; }
}

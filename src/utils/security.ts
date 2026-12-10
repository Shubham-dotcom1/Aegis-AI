import crypto from 'crypto';

const getJwtSecrets = (): { primary: string; verificationKeys: string[] } => {
  const secret = process.env.JWT_SECRET;
  const primary =
    secret && secret.length >= 16
      ? secret
      : crypto
          .createHash('sha256')
          .update(`aegis-jwt:${process.env.SUPABASE_SERVICE_KEY || 'aegis-local-dev-secret-change-me'}`)
          .digest('hex');

  const previous = (process.env.JWT_SECRET_PREVIOUS || '').trim();
  const verificationKeys = previous && previous.length >= 16 ? [primary, previous] : [primary];
  return { primary, verificationKeys };
};

/**
 * Hashes a plaintext password using scrypt with a unique 16-byte random salt.
 * Format: scrypt$<saltHex>$<derivedKeyHex>
 */
export const hashPassword = (password: string): string => {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
};

/**
 * Verifies a plaintext password against a stored scrypt hash in constant time.
 */
export const verifyPassword = (password: string, storedHash: string): boolean => {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  if (!salt || !originalHex) return false;

  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const originalBuf = Buffer.from(originalHex, 'hex');
    if (derived.length !== originalBuf.length) return false;
    return crypto.timingSafeEqual(derived, originalBuf);
  } catch {
    return false;
  }
};

export interface JwtPayload {
  sub: string;
  auth_id?: string;
  org_id: string;
  email: string;
  role: string;
  token_type: 'access' | 'refresh';
  iss?: string;
  aud?: string;
  nbf?: number;
  iat?: number;
  exp?: number;
}

const toBase64Url = (input: Buffer | string): string =>
  Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

const fromBase64Url = (input: string): Buffer => {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
};

/**
 * Signs a compact HMAC-SHA256 JWT token using JWT_SECRET with issuer, audience, and key-id claims.
 */
export const signJwt = (payload: Omit<JwtPayload, 'iat' | 'exp'>, ttlSeconds = 86400): string => {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: JwtPayload = {
    iss: 'aegis-ai',
    aud: 'aegis-api',
    nbf: now,
    ...payload,
    iat: now,
    exp: now + ttlSeconds
  };

  const kid = (process.env.JWT_KEY_ID || 'k1').trim();
  const headerEncoded = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid }));
  const payloadEncoded = toBase64Url(JSON.stringify(fullPayload));
  const signingInput = `${headerEncoded}.${payloadEncoded}`;

  const { primary } = getJwtSecrets();
  const sig = crypto
    .createHmac('sha256', primary)
    .update(signingInput)
    .digest();

  return `${signingInput}.${toBase64Url(sig)}`;
};

/**
 * Verifies an HMAC-SHA256 JWT token (supporting JWT_SECRET_PREVIOUS rotation),
 * algorithm checks, signature timing-safe equality, nbf, exp, issuer, audience, and token_type.
 */
export const verifyJwt = (token: string, expectedType?: 'access' | 'refresh'): JwtPayload | null => {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;

  try {
    const header = JSON.parse(fromBase64Url(headerB64).toString('utf8')) as { alg?: string; typ?: string };
    if (header.alg !== 'HS256' || (header.typ && header.typ !== 'JWT')) {
      return null;
    }

    const providedSig = fromBase64Url(sigB64);
    const { verificationKeys } = getJwtSecrets();

    const signatureValid = verificationKeys.some((key) => {
      const expectedSig = crypto.createHmac('sha256', key).update(signingInput).digest();
      return expectedSig.length === providedSig.length && crypto.timingSafeEqual(expectedSig, providedSig);
    });

    if (!signatureValid) return null;

    const payload = JSON.parse(fromBase64Url(payloadB64).toString('utf8')) as JwtPayload;
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now) return null;
    if (payload.nbf && payload.nbf > now + 30) return null;
    if (payload.iss && payload.iss !== 'aegis-ai') return null;
    if (payload.aud && payload.aud !== 'aegis-api') return null;
    if (expectedType && payload.token_type !== expectedType) return null;
    return payload;
  } catch {
    return null;
  }
};

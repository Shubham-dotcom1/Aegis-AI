import { Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../config/supabase';
import { verifyJwt } from '../utils/security';

export const authClient = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_ANON_KEY || '',
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

export const implicitAuthClient = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_ANON_KEY || '',
  {
    auth: {
      flowType: 'implicit',
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  }
);

export type Role = 'OWNER' | 'ADMIN' | 'USER' | 'ACCOUNTANT' | 'REVIEWER' | 'VIEWER';

export interface AuthedUser {
  id: string;
  authId: string;
  orgId: string;
  role: Role;
  email: string;
}

const SANDBOX_ORG_ID = process.env.DEFAULT_ORG_ID || '33b1b855-8da9-4ffb-aaf2-7e1d750975f7';

let cachedSandboxUser: AuthedUser | null = null;
let sandboxLookupPromise: Promise<AuthedUser> | null = null;

async function resolveSandboxUser(): Promise<AuthedUser> {
  if (cachedSandboxUser) return cachedSandboxUser;
  if (sandboxLookupPromise) return sandboxLookupPromise;

  sandboxLookupPromise = (async (): Promise<AuthedUser> => {
    const sandboxEmail = 'sandbox@aegis.ai';
    try {
      let { data: userRow } = await supabase
        .from('users')
        .select('*')
        .eq('email', sandboxEmail)
        .maybeSingle();

      if (!userRow) {
        let orgId = SANDBOX_ORG_ID;
        const { data: orgCheck } = await supabase
          .from('organizations')
          .select('id')
          .eq('id', orgId)
          .maybeSingle();

        if (!orgCheck) {
          const { data: firstOrg } = await supabase
            .from('organizations')
            .select('id')
            .limit(1)
            .maybeSingle();

          if (firstOrg) {
            orgId = firstOrg.id;
          } else {
            const { data: newOrg } = await supabase
              .from('organizations')
              .insert([{ id: orgId, name: 'Acme Accounting' }])
              .select()
              .maybeSingle();
            if (newOrg) orgId = newOrg.id;
          }
        }

        const { data: upserted } = await supabase
          .from('users')
          .upsert([{ email: sandboxEmail, org_id: orgId, role: 'USER' }], { onConflict: 'email' })
          .select()
          .maybeSingle();

        userRow = upserted || userRow;
      }

      if (userRow) {
        cachedSandboxUser = {
          id: userRow.id,
          authId: userRow.auth_id || 'sandbox-auth-id',
          orgId: userRow.org_id || SANDBOX_ORG_ID,
          role: ((userRow.role || 'USER').toUpperCase()) as Role,
          email: userRow.email || sandboxEmail,
        };
        return cachedSandboxUser;
      }
    } catch (e) {
      console.warn('[Sandbox Auth] DB resolution fallback triggered:', (e as Error).message);
    }

    return {
      id: '00000000-0000-0000-0000-000000000001',
      authId: 'sandbox-auth-id',
      orgId: SANDBOX_ORG_ID,
      role: 'USER',
      email: sandboxEmail,
    };
  })().finally(() => {
    sandboxLookupPromise = null;
  });

  return sandboxLookupPromise;
}

export const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const header = req.headers.authorization;
    const isSandboxAllowed = process.env.NODE_ENV !== 'production' && process.env.ENABLE_SANDBOX !== 'false';

    if (header?.startsWith('Bearer ') && !header.includes('mock-token')) {
      const token = header.slice('Bearer '.length).trim();

      // 1. Verify HMAC-SHA256 token signed with JWT_SECRET
      const jwtPayload = verifyJwt(token, 'access');
      if (jwtPayload) {
        req.user = {
          id: jwtPayload.sub,
          authId: jwtPayload.auth_id || jwtPayload.sub,
          orgId: jwtPayload.org_id,
          role: (jwtPayload.role || 'USER').toUpperCase() as Role,
          email: jwtPayload.email,
        };
        next();
        return;
      }

      // 2. Fallback: verify direct Supabase Auth JWT if supplied
      const { data: authData, error: authError } = await authClient.auth.getUser(token);
      if (authError || !authData?.user) {
        res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired token' } });
        return;
      }

      const authUser = authData.user;
      let { data: userRow, error: userError } = await supabase
        .from('users')
        .select('id, org_id, role, email, auth_id')
        .eq('auth_id', authUser.id)
        .maybeSingle();

      if (!userRow && authUser.email) {
        const { data: emailMatch } = await supabase
          .from('users')
          .select('id, org_id, role, email, auth_id')
          .eq('email', authUser.email.toLowerCase())
          .maybeSingle();

        if (emailMatch) {
          await supabase
            .from('users')
            .update({ auth_id: authUser.id })
            .eq('id', emailMatch.id);
          userRow = { ...emailMatch, auth_id: authUser.id };
        }
      }

      if (userError || !userRow) {
        res.status(403).json({ success: false, error: { code: 'NO_ORG_MEMBERSHIP', message: 'User is not linked to an organization' } });
        return;
      }

      req.user = {
        id: userRow.id,
        authId: authUser.id,
        orgId: userRow.org_id,
        role: (userRow.role || 'USER').toUpperCase() as Role,
        email: userRow.email,
      };
      next();
      return;
    }

    if (isSandboxAllowed) {
      req.user = await resolveSandboxUser();
      next();
      return;
    }

    res.status(401).json({ success: false, error: { code: 'MISSING_TOKEN', message: 'Authorization header required' } });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'AUTH_INTERNAL_ERROR', message: err.message } });
  }
};

export const requireRole = (...allowed: Role[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: { code: 'MISSING_TOKEN', message: 'Authorization header required' } });
      return;
    }
    if (!allowed.includes(req.user.role)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    next();
  };
};

export const requireAdmin = requireRole('OWNER', 'ADMIN');

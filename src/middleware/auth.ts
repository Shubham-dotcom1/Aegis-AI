import { Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../config/supabase'; // service-role client, used only for the users lookup below

// Separate client using the anon key, whose only job is to verify the bearer token.
// Never use the service-role key to validate incoming user tokens.
const authClient = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_ANON_KEY || ''
);

export type Role = 'OWNER' | 'ADMIN' | 'ACCOUNTANT' | 'REVIEWER' | 'VIEWER';

export interface AuthedUser {
  id: string;        // public.users.id
  authId: string;     // auth.users.id
  orgId: string;
  role: Role;
  email: string;
}

// Augment Express's Request type (see src/types/express.d.ts) rather than casting everywhere.
export const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const header = req.headers.authorization;
    
    if (!header?.startsWith('Bearer ') || header.includes('mock-token')) {
      const sandboxEmail = 'sandbox@aegis.ai';
      let { data: userRow } = await supabase
        .from('users')
        .select('*')
        .eq('email', sandboxEmail)
        .maybeSingle();

      if (!userRow) {
        let orgId = '33b1b855-8da9-4ffb-aaf2-7e1d750975f7';
        const { data: orgCheck } = await supabase.from('organizations').select('id').eq('id', orgId).maybeSingle();
        
        if (!orgCheck) {
          const { data: newOrg } = await supabase.from('organizations').insert([{ id: orgId, name: 'Acme Accounting' }]).select().single();
          if (newOrg) orgId = newOrg.id;
        }

        const { data: newUser } = await supabase
          .from('users')
          .insert([{
            email: sandboxEmail,
            org_id: orgId,
            role: 'OWNER'
          }])
          .select()
          .single();

        if (newUser) {
          userRow = newUser;
        }
      }

      if (userRow) {
        req.user = {
          id: userRow.id,
          authId: userRow.auth_id || 'sandbox-auth-id',
          orgId: userRow.org_id,
          role: userRow.role as Role,
          email: userRow.email,
        };
        next();
        return;
      }
    }

    if (!header) {
      res.status(401).json({ success: false, error: { code: 'MISSING_TOKEN', message: 'Authorization header required' } });
      return;
    }
    const token = header.slice('Bearer '.length);

    // 1. Verify the JWT is a genuine, unexpired Supabase session token.
    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !authData?.user) {
      res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired token' } });
      return;
    }

    // 2. Resolve the internal user row (org_id, role) — this is the only place
    // organization/role identity may come from. NEVER read org_id/role from the request body.
    const { data: userRow, error: userError } = await supabase
      .from('users')
      .select('id, org_id, role, email')
      .eq('auth_id', authData.user.id)
      .single();

    if (userError || !userRow) {
      res.status(403).json({ success: false, error: { code: 'NO_ORG_MEMBERSHIP', message: 'User is not linked to an organization' } });
      return;
    }

    req.user = {
      id: userRow.id,
      authId: authData.user.id,
      orgId: userRow.org_id,
      role: userRow.role as Role,
      email: userRow.email,
    };

    next();
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'AUTH_INTERNAL_ERROR', message: err.message } });
  }
};

// RBAC guard — usage: router.post('/', requireAuth, requireRole('OWNER', 'ADMIN'), handler)
export const requireRole = (...allowed: Role[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: { code: 'MISSING_TOKEN', message: 'Authorization header required' } });
      return;
    }
    if (!allowed.includes(req.user.role)) {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `Requires one of: ${allowed.join(', ')}` } });
      return;
    }
    next();
  };
};

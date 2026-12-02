import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { authClient, implicitAuthClient, Role } from '../middleware/auth';
import { hashPassword, verifyPassword, signJwt, verifyJwt } from '../utils/security';

const ALLOWED_OAUTH_PROVIDERS = new Set(['google', 'github', 'azure', 'facebook', 'linkedin_oidc']);
const DEFAULT_ADMIN_ORG_ID = process.env.DEFAULT_ORG_ID || '33b1b855-8da9-4ffb-aaf2-7e1d750975f7';
const pendingWorkspaceProvisions = new Map<string, Promise<any>>();

const normalizeProvider = (raw: string): string | null => {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'microsoft') return 'azure';
  if (lower === 'linkedin') return 'linkedin_oidc';
  return ALLOWED_OAUTH_PROVIDERS.has(lower) ? lower : null;
};

const isAdminRole = (role: string): boolean => {
  const upper = (role || '').toUpperCase();
  return upper === 'OWNER' || upper === 'ADMIN';
};

const getConfiguredAdminEmail = (): string =>
  (process.env.ADMIN_EMAIL || 'admin@aegis.ai').trim().toLowerCase();

const getConfiguredAdminHash = (): string =>
  (process.env.ADMIN_PASSWORD_HASH || '').trim();

const issueTokenPair = (user: {
  id: string;
  auth_id?: string;
  org_id: string;
  email: string;
  role: string;
}) => {
  const access_token = signJwt(
    {
      sub: user.id,
      auth_id: user.auth_id || user.id,
      org_id: user.org_id,
      email: user.email,
      role: user.role,
      token_type: 'access'
    },
    86400
  );
  const refresh_token = signJwt(
    {
      sub: user.id,
      auth_id: user.auth_id || user.id,
      org_id: user.org_id,
      email: user.email,
      role: user.role,
      token_type: 'refresh'
    },
    604800
  );
  return {
    access_token,
    refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + 86400
  };
};

/**
 * Provisions a separate, isolated workspace for a Normal User (NEVER creates Admins).
 */
async function ensureNormalUserWorkspace(params: {
  authId: string;
  email: string;
  fullName?: string;
  companyName?: string;
}) {
  const cleanEmail = params.email.trim().toLowerCase();
  const inFlight = pendingWorkspaceProvisions.get(cleanEmail);
  if (inFlight) {
    return inFlight;
  }

  const task = (async () => {
    let { data: userRow } = await supabase
      .from('users')
      .select('id, auth_id, org_id, role, email, created_at')
      .eq('auth_id', params.authId)
      .maybeSingle();

    if (!userRow) {
      const { data: byEmail } = await supabase
        .from('users')
        .select('id, auth_id, org_id, role, email, created_at')
        .ilike('email', cleanEmail)
        .maybeSingle();

      if (byEmail) {
        if (byEmail.auth_id !== params.authId) {
          await supabase
            .from('users')
            .update({ auth_id: params.authId })
            .eq('id', byEmail.id);
        }
        userRow = { ...byEmail, auth_id: params.authId };
      }
    }

    let orgRow: any = null;

    if (!userRow) {
      const workspaceName =
        (params.companyName || '').trim() ||
        `${params.fullName || cleanEmail.split('@')[0]}'s Workspace`;

      const { data: createdOrg, error: orgError } = await supabase
        .from('organizations')
        .insert([{ name: workspaceName }])
        .select('id, name, created_at')
        .single();

      if (orgError || !createdOrg) {
        throw new Error(`Failed to provision workspace: ${orgError?.message || 'Unknown error'}`);
      }

      const { data: createdUser, error: userError } = await supabase
        .from('users')
        .insert([{
          auth_id: params.authId,
          org_id: createdOrg.id,
          email: cleanEmail,
          role: 'USER'
        }])
        .select('id, auth_id, org_id, role, email, created_at')
        .single();

      if (userError || !createdUser) {
        await supabase.from('organizations').delete().eq('id', createdOrg.id);

        // Handle concurrent race on users_email_key by resolving the existing row cleanly
        if (userError?.code === '23505' || /duplicate key/i.test(userError?.message || '')) {
          const { data: existingByEmail } = await supabase
            .from('users')
            .select('id, auth_id, org_id, role, email, created_at')
            .ilike('email', cleanEmail)
            .maybeSingle();

          if (existingByEmail) {
            if (existingByEmail.auth_id !== params.authId) {
              await supabase
                .from('users')
                .update({ auth_id: params.authId })
                .eq('id', existingByEmail.id);
            }
            userRow = { ...existingByEmail, auth_id: params.authId };
          } else {
            throw new Error(`Failed to create user record: ${userError?.message || 'Unknown error'}`);
          }
        } else {
          throw new Error(`Failed to create user record: ${userError?.message || 'Unknown error'}`);
        }
      } else {
        userRow = createdUser;
        orgRow = createdOrg;
      }
    }

    if (userRow?.org_id && !orgRow) {
      const { data: existingOrg } = await supabase
        .from('organizations')
        .select('id, name')
        .eq('id', userRow.org_id)
        .maybeSingle();
      orgRow = existingOrg;
    }

    if (!userRow) {
      throw new Error('Failed to resolve user profile.');
    }

    const resolvedRole = isAdminRole(userRow.role) ? 'USER' : (userRow.role || 'USER').toUpperCase();

    return {
      id: userRow.id,
      auth_id: params.authId,
      email: userRow.email || cleanEmail,
      full_name: params.fullName || cleanEmail.split('@')[0],
      role: resolvedRole,
      is_admin: false,
      org_id: userRow.org_id,
      org_name: orgRow?.name || 'Workspace'
    };
  })();

  pendingWorkspaceProvisions.set(cleanEmail, task);
  try {
    return await task;
  } finally {
    pendingWorkspaceProvisions.delete(cleanEmail);
  }
}

/**
 * Public Normal User Signup — creates a separate account with scrypt password hash + JWT_SECRET tokens.
 */
export const signup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password, full_name, company_name } = req.body || {};

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    if (String(password).length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (cleanEmail === getConfiguredAdminEmail()) {
      res.status(409).json({ error: 'This email address cannot be registered.' });
      return;
    }

    const fullName = (full_name || '').trim() || cleanEmail.split('@')[0];
    const passwordHash = hashPassword(String(password));

    const { data: createdAuth, error: createError } = await supabase.auth.admin.createUser({
      email: cleanEmail,
      password: String(password),
      email_confirm: true,
      user_metadata: {
        full_name: fullName,
        account_type: 'user',
        password_hash: passwordHash
      }
    });

    if (createError || !createdAuth?.user) {
      const msg = createError?.message || 'Could not create account.';
      const status = msg.toLowerCase().includes('already') ? 409 : 400;
      res.status(status).json({ error: msg });
      return;
    }

    let userMeta;
    try {
      userMeta = await ensureNormalUserWorkspace({
        authId: createdAuth.user.id,
        email: cleanEmail,
        fullName,
        companyName: company_name
      });
    } catch (err) {
      await supabase.auth.admin.deleteUser(createdAuth.user.id).catch(() => {});
      throw err;
    }

    const tokens = issueTokenPair(userMeta);

    res.status(201).json({
      ...tokens,
      user: userMeta
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Public Normal User Login — verifies scrypt password hash / Supabase Auth and issues JWT_SECRET tokens.
 */
export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body || {};

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Never allow Admin credential login on the public user login endpoint
    if (cleanEmail === getConfiguredAdminEmail()) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const { data: authData, error: authError } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: String(password)
    });

    if (authError || !authData?.user) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const storedScryptHash = authData.user.user_metadata?.password_hash;
    if (storedScryptHash) {
      if (!verifyPassword(String(password), storedScryptHash)) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
    } else {
      await supabase.auth.admin.updateUserById(authData.user.id, {
        user_metadata: {
          ...authData.user.user_metadata,
          password_hash: hashPassword(String(password))
        }
      }).catch(() => {});
    }

    const fullName = authData.user.user_metadata?.full_name || authData.user.user_metadata?.name;
    const userMeta = await ensureNormalUserWorkspace({
      authId: authData.user.id,
      email: authData.user.email || cleanEmail,
      fullName
    });

    const tokens = issueTokenPair(userMeta);

    res.status(200).json({
      ...tokens,
      user: userMeta
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Single Admin Account Login (hidden route, scrypt hash + JWT_SECRET, no signup allowed).
 */
export const adminPortalLogin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      res.status(400).json({ error: 'Credentials required.' });
      return;
    }

    const configuredEmail = getConfiguredAdminEmail();
    const configuredHash = getConfiguredAdminHash();
    const cleanEmail = String(email).trim().toLowerCase();

    if (!configuredHash || cleanEmail !== configuredEmail || !verifyPassword(String(password), configuredHash)) {
      res.status(401).json({ error: 'Invalid administrator credentials.' });
      return;
    }

    // Resolve single admin organization & user row
    let orgRow: any = null;
    const { data: defaultOrg } = await supabase
      .from('organizations')
      .select('id, name')
      .eq('id', DEFAULT_ADMIN_ORG_ID)
      .maybeSingle();

    if (defaultOrg) {
      orgRow = defaultOrg;
    } else {
      const { data: firstOrg } = await supabase
        .from('organizations')
        .select('id, name')
        .limit(1)
        .maybeSingle();
      if (firstOrg) {
        orgRow = firstOrg;
      } else {
        const { data: createdOrg } = await supabase
          .from('organizations')
          .insert([{ id: DEFAULT_ADMIN_ORG_ID, name: 'Acme Accounting' }])
          .select('id, name')
          .single();
        orgRow = createdOrg;
      }
    }

    const orgId = orgRow?.id || DEFAULT_ADMIN_ORG_ID;

    let { data: adminRow } = await supabase
      .from('users')
      .select('id, org_id, email, role, auth_id')
      .eq('email', configuredEmail)
      .maybeSingle();

    if (!adminRow) {
      const { data: createdAdmin, error: insertErr } = await supabase
        .from('users')
        .insert([{ email: configuredEmail, org_id: orgId, role: 'OWNER' }])
        .select('id, org_id, email, role, auth_id')
        .single();
      if (insertErr) throw insertErr;
      adminRow = createdAdmin;
    } else if (!isAdminRole(adminRow.role)) {
      await supabase.from('users').update({ role: 'OWNER' }).eq('id', adminRow.id);
      adminRow.role = 'OWNER';
    }

    const adminMeta = {
      id: adminRow.id,
      auth_id: adminRow.auth_id || adminRow.id,
      email: configuredEmail,
      full_name: 'Administrator',
      role: (adminRow.role || 'OWNER').toUpperCase(),
      is_admin: true,
      org_id: adminRow.org_id || orgId,
      org_name: orgRow?.name || 'Acme Accounting'
    };

    const tokens = issueTokenPair(adminMeta);

    res.status(200).json({
      ...tokens,
      user: adminMeta
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const startOAuth = async (req: Request, res: Response): Promise<void> => {
  try {
    const providerParam = String(req.params.provider || '');
    const provider = normalizeProvider(providerParam);
    if (!provider) {
      res.status(400).json({ error: `Unsupported OAuth provider "${providerParam}".` });
      return;
    }

    const redirectTo = typeof req.query.redirect_to === 'string' && req.query.redirect_to
      ? req.query.redirect_to
      : 'http://localhost:5173/auth';

    const { data, error } = await implicitAuthClient.auth.signInWithOAuth({
      provider: provider as any,
      options: {
        redirectTo,
        skipBrowserRedirect: true
      }
    });

    if (error || !data?.url) {
      res.status(400).json({ error: error?.message || `Could not initiate ${provider} OAuth.` });
      return;
    }

    res.status(200).json({ url: data.url, provider });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const completeOAuthSession = async (req: Request, res: Response): Promise<void> => {
  try {
    const { access_token, company_name } = req.body || {};
    if (!access_token) {
      res.status(400).json({ error: 'OAuth access_token is required.' });
      return;
    }

    const { data: authData, error: authError } = await authClient.auth.getUser(String(access_token));
    if (authError || !authData?.user) {
      res.status(401).json({ error: authError?.message || 'Invalid or expired OAuth token.' });
      return;
    }

    const authUser = authData.user;
    const cleanEmail = (authUser.email || '').trim().toLowerCase();

    if (cleanEmail && cleanEmail === getConfiguredAdminEmail()) {
      res.status(403).json({ error: 'Use dedicated authentication for this account.' });
      return;
    }

    const fullName =
      authUser.user_metadata?.full_name ||
      authUser.user_metadata?.name ||
      cleanEmail.split('@')[0];

    const userMeta = await ensureNormalUserWorkspace({
      authId: authUser.id,
      email: cleanEmail || `${authUser.id}@oauth.aegis.ai`,
      fullName,
      companyName: company_name
    });

    const tokens = issueTokenPair(userMeta);

    res.status(200).json({
      ...tokens,
      user: userMeta
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const refreshSession = async (req: Request, res: Response): Promise<void> => {
  try {
    const { refresh_token } = req.body || {};
    if (!refresh_token) {
      res.status(400).json({ error: 'refresh_token is required' });
      return;
    }

    const verified = verifyJwt(String(refresh_token), 'refresh');
    if (verified) {
      const tokens = issueTokenPair({
        id: verified.sub,
        auth_id: verified.auth_id,
        org_id: verified.org_id,
        email: verified.email,
        role: verified.role
      });
      res.status(200).json(tokens);
      return;
    }

    const { data, error } = await authClient.auth.refreshSession({ refresh_token: String(refresh_token) });
    if (error || !data?.session) {
      res.status(401).json({ error: error?.message || 'Session refresh failed' });
      return;
    }

    res.status(200).json({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_at: data.session.expires_at
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getMe = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const { data: orgRow } = await supabase
      .from('organizations')
      .select('id, name')
      .eq('id', user.orgId)
      .maybeSingle();

    res.status(200).json({
      data: {
        id: user.id,
        auth_id: user.authId,
        email: user.email,
        role: user.role,
        is_admin: isAdminRole(user.role),
        org_id: user.orgId,
        org_name: orgRow?.name || 'Workspace'
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── Hidden Admin Team Management Endpoints (Admin-only) ────────────────────

export const listTeamMembers = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('users')
      .select('id, email, role, auth_id, created_at')
      .eq('org_id', orgId)
      .order('created_at', { ascending: true });

    if (error) throw error;
    res.status(200).json({ data: data || [] });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createTeamMember = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { email, password, full_name, role } = req.body || {};

    if (!email || !password) {
      res.status(400).json({ error: 'Email and initial password are required.' });
      return;
    }

    if (String(password).length < 6) {
      res.status(400).json({ error: 'Initial password must be at least 6 characters.' });
      return;
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const targetRole = String(role || 'USER').toUpperCase();
    const validRoles = ['USER', 'ACCOUNTANT', 'REVIEWER', 'VIEWER'];
    if (!validRoles.includes(targetRole)) {
      res.status(400).json({ error: `Invalid role. Allowed: ${validRoles.join(', ')}` });
      return;
    }

    const { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (existingUser) {
      res.status(409).json({ error: 'A user with this email already belongs to a workspace.' });
      return;
    }

    const { data: createdAuth, error: authErr } = await supabase.auth.admin.createUser({
      email: cleanEmail,
      password: String(password),
      email_confirm: true,
      user_metadata: {
        full_name: (full_name || '').trim() || cleanEmail.split('@')[0],
        account_type: 'user',
        password_hash: hashPassword(String(password))
      }
    });

    if (authErr || !createdAuth?.user) {
      res.status(400).json({ error: authErr?.message || 'Failed to provision member auth account.' });
      return;
    }

    const { data, error } = await supabase
      .from('users')
      .insert([{
        auth_id: createdAuth.user.id,
        org_id: orgId,
        email: cleanEmail,
        role: targetRole
      }])
      .select('id, email, role, created_at')
      .single();

    if (error) throw error;
    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const updateTeamMemberRole = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { userId } = req.params;
    const { role } = req.body || {};
    const nextRole = String(role || '').toUpperCase();

    if (!['USER', 'ACCOUNTANT', 'REVIEWER', 'VIEWER'].includes(nextRole)) {
      res.status(400).json({ error: 'Invalid role specified.' });
      return;
    }

    if (userId === req.user!.id) {
      res.status(400).json({ error: 'Cannot alter primary administrator role.' });
      return;
    }

    const { data, error } = await supabase
      .from('users')
      .update({ role: nextRole })
      .eq('id', userId)
      .eq('org_id', orgId)
      .select('id, email, role, created_at')
      .single();

    if (error || !data) {
      res.status(404).json({ error: 'Member not found.' });
      return;
    }

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const removeTeamMember = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { userId } = req.params;

    if (userId === req.user!.id) {
      res.status(400).json({ error: 'Cannot delete primary administrator.' });
      return;
    }

    const { data: targetUser } = await supabase
      .from('users')
      .select('id, auth_id')
      .eq('id', userId)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!targetUser) {
      res.status(404).json({ error: 'Member not found.' });
      return;
    }

    const { error } = await supabase
      .from('users')
      .delete()
      .eq('id', userId)
      .eq('org_id', orgId);

    if (error) throw error;

    if (targetUser.auth_id) {
      await supabase.auth.admin.deleteUser(targetUser.auth_id).catch(() => {});
    }

    res.status(200).json({ message: 'Member removed successfully.' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

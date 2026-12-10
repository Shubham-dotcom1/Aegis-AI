import { Request, Response, NextFunction } from 'express';
import { Role } from './auth';

export type Permission =
  | 'documents.read'
  | 'documents.upload'
  | 'documents.delete'
  | 'invoices.read'
  | 'invoices.create'
  | 'financial_data.read'
  | 'reports.read'
  | 'reports.export'
  | 'ai.chat'
  | 'ai.tools.execute'
  | 'users.manage'
  | 'organization.manage';

const ALL_PERMISSIONS: Permission[] = [
  'documents.read',
  'documents.upload',
  'documents.delete',
  'invoices.read',
  'invoices.create',
  'financial_data.read',
  'reports.read',
  'reports.export',
  'ai.chat',
  'ai.tools.execute',
  'users.manage',
  'organization.manage',
];

/**
 * Granular role-to-permission matrix mapped strictly onto Aegis AI's existing DB roles.
 * Preserves existing standard USER workflows while keeping destructive/admin controls isolated.
 */
export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  OWNER: new Set<Permission>(ALL_PERMISSIONS),
  ADMIN: new Set<Permission>(ALL_PERMISSIONS),
  ACCOUNTANT: new Set<Permission>([
    'documents.read',
    'documents.upload',
    'documents.delete',
    'invoices.read',
    'invoices.create',
    'financial_data.read',
    'reports.read',
    'reports.export',
    'ai.chat',
    'ai.tools.execute',
  ]),
  REVIEWER: new Set<Permission>([
    'documents.read',
    'invoices.read',
    'financial_data.read',
    'reports.read',
    'ai.chat',
  ]),
  USER: new Set<Permission>([
    'documents.read',
    'documents.upload',
    'documents.delete',
    'invoices.read',
    'invoices.create',
    'financial_data.read',
    'reports.read',
    'reports.export',
    'ai.chat',
    'ai.tools.execute',
  ]),
  VIEWER: new Set<Permission>([
    'documents.read',
    'invoices.read',
    'financial_data.read',
    'reports.read',
    'ai.chat',
  ]),
};

export const hasPermission = (role: string | undefined, permission: Permission): boolean => {
  if (!role) return false;
  const normalized = role.trim().toUpperCase() as Role;
  const perms = ROLE_PERMISSIONS[normalized];
  return perms ? perms.has(permission) : false;
};

export const getPermissionsForRole = (role: string | undefined): Permission[] => {
  if (!role) return [];
  const normalized = role.trim().toUpperCase() as Role;
  const perms = ROLE_PERMISSIONS[normalized];
  return perms ? Array.from(perms) : [];
};

/**
 * Unified backend RBAC authorization middleware.
 * Must always run after `requireAuth` so `req.user` is verified server-side.
 */
export const requirePermission = (...required: Permission[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: { code: 'MISSING_TOKEN', message: 'Authorization header required' },
      });
      return;
    }

    const missing = required.filter((perm) => !hasPermission(req.user!.role, perm));
    if (missing.length > 0) {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN_PERMISSION',
          message: `Insufficient permissions (${missing.join(', ')})`,
        },
      });
      return;
    }

    next();
  };
};

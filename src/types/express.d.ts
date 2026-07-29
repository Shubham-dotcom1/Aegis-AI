import { AuthedUser } from '../middleware/auth';

declare global {
  namespace Express {
    interface Request {
      user?: AuthedUser;
    }
  }
}

export {};

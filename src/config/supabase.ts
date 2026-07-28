import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY || '';

if (!supabaseUrl || !supabaseServiceKey) {
  console.warn('Warning: Supabase URL or Service Key is missing in environment variables.');
}

// We use the service_role key to bypass RLS in the backend worker/admin APIs
export const supabase = createClient(supabaseUrl, supabaseServiceKey);

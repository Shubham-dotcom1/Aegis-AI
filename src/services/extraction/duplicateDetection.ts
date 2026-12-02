import { supabase } from '../../config/supabase';
import { normalizeInvoiceNumber } from './hashService';

export interface DuplicateFileCheckResult {
  exists: boolean;
  document?: {
    id: string;
    document_type: string | null;
    status: string | null;
    ai_confidence_score: number | null;
    storage_key: string | null;
    storage_path: string | null;
    page_count: number | null;
    created_at: string;
  };
  invoice?: {
    id: string;
    invoice_number: string;
    vendor_name: string;
    total_amount: number;
    status: string;
    created_at: string;
  };
}

export const findExistingByFileHash = async (
  orgId: string,
  fileHash: string
): Promise<DuplicateFileCheckResult> => {
  const cleanHash = fileHash.trim().toLowerCase();

  try {
    const { data: doc } = await supabase
      .from('documents')
      .select('id, document_type, status, ai_confidence_score, storage_key, storage_path, page_count, created_at')
      .eq('org_id', orgId)
      .eq('file_hash', cleanHash)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: inv } = await supabase
      .from('invoices')
      .select('id, invoice_number, vendor_name, total_amount, status, created_at')
      .eq('org_id', orgId)
      .eq('file_hash', cleanHash)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    return {
      exists: Boolean(doc || inv),
      document: doc || undefined,
      invoice: inv || undefined,
    };
  } catch {
    return { exists: false };
  }
};

export interface InvoiceDuplicateCandidate {
  id: string;
  invoice_number: string;
  vendor_name: string;
  vendor_gstin: string | null;
  total_amount: number;
  status: string;
  match_reason: 'vendor_gstin_and_invoice_number' | 'normalized_invoice_number';
}

export const findInvoiceDuplicateCandidates = async (params: {
  orgId: string;
  vendorGstin: string | null;
  invoiceNumber: string | null;
}): Promise<InvoiceDuplicateCandidate[]> => {
  const normInv = normalizeInvoiceNumber(params.invoiceNumber);
  if (!normInv) return [];

  try {
    if (params.vendorGstin) {
      const { data: gstMatches } = await supabase
        .from('invoices')
        .select('id, invoice_number, vendor_name, vendor_gstin, total_amount, status')
        .eq('org_id', params.orgId)
        .eq('vendor_gstin', params.vendorGstin.toUpperCase())
        .eq('normalized_invoice_number', normInv)
        .limit(5);

      if (gstMatches && gstMatches.length > 0) {
        return gstMatches.map((m) => ({
          ...m,
          match_reason: 'vendor_gstin_and_invoice_number',
        }));
      }
    }

    const { data: numMatches } = await supabase
      .from('invoices')
      .select('id, invoice_number, vendor_name, vendor_gstin, total_amount, status')
      .eq('org_id', params.orgId)
      .eq('normalized_invoice_number', normInv)
      .limit(5);

    return (numMatches || []).map((m) => ({
      ...m,
      match_reason: 'normalized_invoice_number',
    }));
  } catch {
    return [];
  }
};

export interface VendorMatchCandidate {
  id: string;
  name: string;
  match_type: 'exact_name' | 'fuzzy_candidate';
}

/**
 * Resolves candidate vendor/client records strictly within `orgId` without ever auto-merging two fuzzy matches.
 */
export const findVendorCandidates = async (
  orgId: string,
  vendorName: string | null
): Promise<VendorMatchCandidate[]> => {
  if (!vendorName || vendorName.trim().length < 2) return [];
  const cleanName = vendorName.trim();

  try {
    const { data: exact } = await supabase
      .from('clients')
      .select('id, name')
      .eq('org_id', orgId)
      .ilike('name', cleanName)
      .limit(3);

    if (exact && exact.length > 0) {
      return exact.map((c) => ({ id: c.id, name: c.name, match_type: 'exact_name' }));
    }

    const token = cleanName.split(/\s+/)[0];
    if (!token || token.length < 2) return [];

    const { data: fuzzy } = await supabase
      .from('clients')
      .select('id, name')
      .eq('org_id', orgId)
      .ilike('name', `%${token}%`)
      .limit(5);

    return (fuzzy || []).map((c) => ({ id: c.id, name: c.name, match_type: 'fuzzy_candidate' }));
  } catch {
    return [];
  }
};

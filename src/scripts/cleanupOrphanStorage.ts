import { supabase } from '../config/supabase';
import { extractStoragePathFromUrl, listAllBucketObjects } from '../utils/storageHelper';

const isDryRun = !process.argv.includes('--apply');

async function collectReferencedPaths(bucket: 'invoices' | 'documents'): Promise<Set<string>> {
  const referenced = new Set<string>();

  if (bucket === 'invoices') {
    const { data, error } = await supabase.from('invoices').select('flags');
    if (error) throw error;
    for (const row of data || []) {
      const flags = Array.isArray(row.flags) ? row.flags : [];
      for (const f of flags) {
        if (typeof f === 'string' && f.startsWith('storage_url:')) {
          const url = f.slice('storage_url:'.length);
          const key = extractStoragePathFromUrl(url, 'invoices');
          if (key) referenced.add(key);
        }
      }
    }
  } else {
    const { data, error } = await supabase.from('documents').select('storage_path');
    if (error) throw error;
    for (const row of data || []) {
      if (typeof row.storage_path === 'string' && row.storage_path) {
        const key = extractStoragePathFromUrl(row.storage_path, 'documents') || row.storage_path;
        referenced.add(key);
      }
    }
  }

  return referenced;
}

async function pruneBucket(bucket: 'invoices' | 'documents') {
  console.log(`\n=== Scanning bucket: "${bucket}" (${isDryRun ? 'DRY RUN' : 'APPLY MODE'}) ===`);
  let allObjects: string[] = [];
  try {
    allObjects = await listAllBucketObjects(bucket);
  } catch (err: any) {
    console.warn(`Skipping bucket "${bucket}": ${err.message}`);
    return;
  }

  const referenced = await collectReferencedPaths(bucket);
  const keep = allObjects.filter((key) => referenced.has(key));
  const orphans = allObjects.filter((key) => !referenced.has(key));

  console.log(`Total storage objects : ${allObjects.length}`);
  console.log(`Referenced by DB rows : ${keep.length}`);
  console.log(`Unreferenced orphans  : ${orphans.length}`);

  if (orphans.length > 0) {
    console.log('Orphan paths:');
    for (const key of orphans) {
      console.log(`  - ${key}`);
    }
  }

  if (!isDryRun && orphans.length > 0) {
    for (let i = 0; i < orphans.length; i += 100) {
      const batch = orphans.slice(i, i + 100);
      const { error } = await supabase.storage.from(bucket).remove(batch);
      if (error) {
        console.error(`Failed deleting batch in "${bucket}":`, error.message);
      } else {
        console.log(`Deleted ${batch.length} orphan file(s) from "${bucket}".`);
      }
    }
  }
}

async function main() {
  await pruneBucket('invoices');
  await pruneBucket('documents');
  if (isDryRun) {
    console.log('\nDry run complete. Re-run with --apply to remove unreferenced orphan files.');
  }
}

main().catch((err) => {
  console.error('Cleanup error:', err);
  process.exit(1);
});

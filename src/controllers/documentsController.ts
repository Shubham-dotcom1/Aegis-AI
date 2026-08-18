import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getDocuments = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    
    // In a real app we'd fetch documents for clients in this org.
    // For now we'll simulate fetching all docs under the org via the clients join.
    const { data, error } = await supabase
      .from('documents')
      .select(`*, clients!inner(id, name, org_id)`)
      .eq('clients.org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const uploadDocument = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    
    // Simulate a document upload and insert a row into the database
    // In a real system, you'd upload req.file to Supabase Storage first.
    const { client_id, document_type } = req.body || {};
    
    // Get physical file if available (multer)
    const file = req.file;
    let fileUrl = '';
    
    if (file) {
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
      const fileName = `${uniqueSuffix}-${file.originalname}`;
      
      const { error: storageError } = await supabase.storage
        .from('documents')
        .upload(fileName, file.buffer, {
          contentType: file.mimetype,
          upsert: false
        });

      if (storageError) {
        throw new Error(`Failed to upload to Supabase: ${storageError.message}`);
      }

      const { data: publicUrlData } = supabase.storage
        .from('documents')
        .getPublicUrl(fileName);
        
      fileUrl = publicUrlData.publicUrl;
    } else {
      fileUrl = `mock_${Date.now()}.pdf`;
    }
    
    // If no client provided, just fetch the first client for the org to link the document to.
    let targetClientId = client_id;
    if (!targetClientId) {
       const { data: clients } = await supabase
         .from('clients')
         .select('id')
         .eq('org_id', orgId)
         .limit(1);
       if (clients && clients.length > 0) {
         targetClientId = clients[0].id;
       } else {
         // Auto-create a default client so uploads always work
         const { data: newClient } = await supabase
           .from('clients')
           .insert([{ org_id: orgId, name: 'Default Client', email: 'default@aegis.ai' }])
           .select()
           .single();
         if (newClient) {
           targetClientId = newClient.id;
         } else {
           res.status(400).json({ error: 'Could not create a default client for this organization.' });
           return;
         }
       }
    }

    const { data, error } = await supabase
      .from('documents')
      .insert([{
        client_id: targetClientId,
        storage_path: fileUrl,
        document_type: document_type || 'other',
        ai_confidence_score: Math.floor(Math.random() * 20) + 80, // Random confidence 80-100
        uploaded_by: 'user'
      }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const deleteDocument = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('documents')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.status(200).json({ message: 'Document deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

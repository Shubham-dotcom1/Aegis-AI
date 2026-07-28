import cron from 'node-cron';
import { supabase } from '../config/supabase';

// Run every day at 9:00 AM
export const startReminderCron = () => {
  cron.schedule('0 9 * * *', async () => {
    console.log('Running reminder cron job...');
    
    try {
      // Find all pending/processing requests where items are not fully provided
      const { data: requests, error: requestsError } = await supabase
        .from('document_requests')
        .select(`
          id,
          client_id,
          status,
          clients (name, email),
          requested_items (id, item_type, is_provided)
        `)
        .in('status', ['pending', 'processing']);

      if (requestsError) throw requestsError;

      if (!requests || requests.length === 0) {
        console.log('No pending requests found.');
        return;
      }

      for (const req of requests) {
        // @ts-ignore
        const missingItems = req.requested_items.filter((item: any) => !item.is_provided);
        
        if (missingItems.length > 0) {
          // In a real application, you would integrate with SendGrid/Resend to send the actual email here.
          // @ts-ignore
          console.log(`[Mock Email] Sending reminder to ${req.clients?.email} for missing items: ${missingItems.map((i:any) => i.item_type).join(', ')}`);
        } else {
          // If all items are provided, maybe auto-update the status to 'needs_review'
          await supabase
            .from('document_requests')
            .update({ status: 'needs_review' })
            .eq('id', req.id);
          console.log(`Request ${req.id} fully provided. Status updated to needs_review.`);
        }
      }
    } catch (error) {
      console.error('Error running reminder cron:', error);
    }
  });

  console.log('Reminder cron job scheduled.');
};

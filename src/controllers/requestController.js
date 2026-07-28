"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getRequests = exports.createRequest = void 0;
const express_1 = require("express");
const supabase_1 = require("../config/supabase");
const createRequest = async (req, res) => {
    try {
        const { client_id, due_date, items } = req.body;
        if (!client_id || !items || !Array.isArray(items)) {
            res.status(400).json({ error: 'client_id and items array are required' });
            return;
        }
        // 1. Create document request
        const { data: request, error: requestError } = await supabase_1.supabase
            .from('document_requests')
            .insert([{ client_id, due_date }])
            .select()
            .single();
        if (requestError)
            throw requestError;
        // 2. Insert requested items
        const requestedItems = items.map(item_type => ({
            request_id: request.id,
            item_type
        }));
        const { error: itemsError } = await supabase_1.supabase
            .from('requested_items')
            .insert(requestedItems);
        if (itemsError)
            throw itemsError;
        // TODO: Send email to client notifying them of the request
        res.status(201).json({
            message: 'Document request created successfully',
            data: request
        });
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
};
exports.createRequest = createRequest;
const getRequests = async (req, res) => {
    try {
        const { client_id } = req.query;
        let query = supabase_1.supabase.from('document_requests').select(`
      *,
      requested_items (*),
      clients (name, email)
    `);
        if (client_id) {
            query = query.eq('client_id', client_id);
        }
        const { data, error } = await query.order('created_at', { ascending: false });
        if (error)
            throw error;
        res.status(200).json({ data });
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
};
exports.getRequests = getRequests;
//# sourceMappingURL=requestController.js.map
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getClient = exports.getClients = exports.createClient = void 0;
const express_1 = require("express");
const supabase_1 = require("../config/supabase");
const createClient = async (req, res) => {
    try {
        const { org_id, name, email } = req.body;
        if (!org_id || !name || !email) {
            res.status(400).json({ error: 'org_id, name, and email are required' });
            return;
        }
        const { data, error } = await supabase_1.supabase
            .from('clients')
            .insert([{ org_id, name, email }])
            .select()
            .single();
        if (error)
            throw error;
        res.status(201).json({ data });
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
};
exports.createClient = createClient;
const getClients = async (req, res) => {
    try {
        const { org_id } = req.query;
        let query = supabase_1.supabase.from('clients').select('*');
        if (org_id) {
            query = query.eq('org_id', org_id);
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
exports.getClients = getClients;
const getClient = async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase_1.supabase
            .from('clients')
            .select('*')
            .eq('id', id)
            .single();
        if (error)
            throw error;
        if (!data) {
            res.status(404).json({ error: 'Client not found' });
            return;
        }
        res.status(200).json({ data });
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
};
exports.getClient = getClient;
//# sourceMappingURL=clientController.js.map
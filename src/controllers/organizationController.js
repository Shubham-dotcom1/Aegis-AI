"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getOrganizations = exports.createOrganization = void 0;
const express_1 = require("express");
const supabase_1 = require("../config/supabase");
const createOrganization = async (req, res) => {
    try {
        const { name } = req.body;
        if (!name) {
            res.status(400).json({ error: 'Organization name is required' });
            return;
        }
        const { data, error } = await supabase_1.supabase
            .from('organizations')
            .insert([{ name }])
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
exports.createOrganization = createOrganization;
const getOrganizations = async (req, res) => {
    try {
        const { data, error } = await supabase_1.supabase
            .from('organizations')
            .select('*')
            .order('created_at', { ascending: false });
        if (error)
            throw error;
        res.status(200).json({ data });
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
};
exports.getOrganizations = getOrganizations;
//# sourceMappingURL=organizationController.js.map
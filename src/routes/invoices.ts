import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { getInvoices, createInvoice, deleteInvoice, uploadInvoice } from '../controllers/invoicesController';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Configure Multer for memory storage
const storage = multer.memoryStorage();
const upload = multer({ storage });

// Apply auth middleware to all routes
router.use(requireAuth);

router.get('/', getInvoices);
router.post('/', createInvoice);
router.post('/upload', upload.single('file'), uploadInvoice);
router.delete('/:id', deleteInvoice);

export default router;

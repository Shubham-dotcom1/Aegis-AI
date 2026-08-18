import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { getDocuments, uploadDocument, deleteDocument } from '../controllers/documentsController';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Configure Multer for memory storage
const storage = multer.memoryStorage();
const upload = multer({ storage });

// Apply auth middleware to all document routes
router.use(requireAuth);

router.get('/', getDocuments);
router.post('/', upload.single('file'), uploadDocument);
router.delete('/:id', deleteDocument);

export default router;

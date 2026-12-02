import { Router } from 'express';
import multer from 'multer';
import {
  createInvoice,
  deleteInvoice,
  getInvoices,
  reviewInvoice,
  uploadInvoice,
} from '../controllers/invoicesController';
import { requireAuth } from '../middleware/auth';

const router = Router();

const maxUploadMb = Math.max(1, Number(process.env.MAX_UPLOAD_SIZE_MB || '25'));
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: {
    fileSize: maxUploadMb * 1024 * 1024,
  },
});

router.use(requireAuth);

router.get('/', getInvoices);
router.post('/', createInvoice);
router.post('/upload', upload.single('file'), uploadInvoice);
router.patch('/:id/review', reviewInvoice);
router.delete('/:id', deleteInvoice);

export default router;

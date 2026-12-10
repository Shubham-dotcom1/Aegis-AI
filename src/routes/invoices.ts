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
import { requirePermission } from '../middleware/rbac';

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

router.get('/', requirePermission('invoices.read'), getInvoices);
router.post('/', requirePermission('invoices.create'), createInvoice);
router.post('/upload', requirePermission('invoices.create'), upload.single('file'), uploadInvoice);
router.patch('/:id/review', requirePermission('invoices.create'), reviewInvoice);
router.delete('/:id', requirePermission('invoices.create'), deleteInvoice);

export default router;

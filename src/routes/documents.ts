import { Router } from 'express';
import multer from 'multer';
import {
  checkDocumentHash,
  createSignedDocumentUpload,
  deleteDocument,
  finalizeSignedUpload,
  getDocumentJobStatus,
  getDocuments,
  getSignedDocumentUrl,
  uploadDocument,
} from '../controllers/documentsController';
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

router.post('/check-hash', requirePermission('documents.read'), checkDocumentHash);
router.post('/signed-upload', requirePermission('documents.upload'), createSignedDocumentUpload);
router.post('/finalize-upload', requirePermission('documents.upload'), finalizeSignedUpload);
router.get('/jobs/:jobId', requirePermission('documents.read'), getDocumentJobStatus);
router.get('/:id/signed-url', requirePermission('documents.read'), getSignedDocumentUrl);
router.get('/', requirePermission('documents.read'), getDocuments);
router.post('/', requirePermission('documents.upload'), upload.single('file'), uploadDocument);
router.delete('/:id', requirePermission('documents.delete'), deleteDocument);

export default router;

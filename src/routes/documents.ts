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

router.post('/check-hash', checkDocumentHash);
router.post('/signed-upload', createSignedDocumentUpload);
router.post('/finalize-upload', finalizeSignedUpload);
router.get('/jobs/:jobId', getDocumentJobStatus);
router.get('/:id/signed-url', getSignedDocumentUrl);
router.get('/', getDocuments);
router.post('/', upload.single('file'), uploadDocument);
router.delete('/:id', deleteDocument);

export default router;

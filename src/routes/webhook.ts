import { Router } from 'express';
import multer from 'multer';
import { handleIncomingEmail } from '../controllers/webhookController';

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

// Endpoint for receiving simulated email webhook with attachment
router.post('/incoming-email', upload.single('attachment'), handleIncomingEmail);

export default router;

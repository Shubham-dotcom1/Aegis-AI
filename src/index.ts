import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import apiRoutes from './routes';

import { startReminderCron } from './services/reminderService';
import { startExtractionWorker, stopExtractionWorker } from './workers/extractionWorker';
import { checkDocumentHash } from './controllers/documentsController';
import { requireAuth } from './middleware/auth';
import { closeRedisClient, isRedisEnabled } from './config/redis';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

import path from 'path';

// Routes
app.use('/api/v1', apiRoutes);
app.post('/api/documents/check-hash', requireAuth, checkDocumentHash);
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Start Cron Jobs & Background Extraction Worker
startReminderCron();
startExtractionWorker();

// Healthcheck
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    message: 'Aegis AI Backend is running',
    redis_enabled: isRedisEnabled(),
  });
});

const server = app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

const shutdown = async () => {
  stopExtractionWorker();
  await closeRedisClient();
  server.close(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

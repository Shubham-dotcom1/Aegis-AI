import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import apiRoutes from './routes';

import { startReminderCron } from './services/reminderService';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

import path from 'path';

// Routes
app.use('/api/v1', apiRoutes);
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Start Cron Jobs
startReminderCron();

// Healthcheck
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'Aegis AI Backend is running' });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

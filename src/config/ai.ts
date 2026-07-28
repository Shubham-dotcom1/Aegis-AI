import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

const apiKey = process.env.GEMINI_API_KEY || '';

if (!apiKey) {
  console.warn('Warning: GEMINI_API_KEY is missing in environment variables.');
}

// Initialize Gemini SDK
export const ai = new GoogleGenAI({ apiKey });

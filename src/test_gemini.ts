import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import path from 'path';

// Load .env from project root explicitly
dotenv.config({ path: path.join(__dirname, '../../../../../../../../d:/My Creation/Aegis AI/.env') }); // Or just hardcode the path

const apiKey = process.env.GEMINI_API_KEY || '';
const ai = new GoogleGenAI({ apiKey });

async function testGemini() {
  try {
    console.log('Testing Gemini API direct call...');
    const prompt = 'Respond with exactly {"test": "success"}';
    const response = await ai.models.generateContent({
      model: 'gemini-pro',
      contents: [{ role: 'user', parts: [{ text: prompt }] }]
    });
    console.log('Success:', response.text);
  } catch (error) {
    console.error('Gemini API Error details:', error);
  }
}

testGemini();

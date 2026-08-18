import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function test() {
  const prompt = `Return a JSON object with keys "hello" and "world"`;
  try {
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash',
      contents: prompt,
      config: { responseMimeType: 'application/json' }
    });
    console.log("TEXT:", response.text);
    console.log("PARSED:", JSON.parse(response.text));
  } catch(e: any) {
    console.error(e.message);
  }
}
test();

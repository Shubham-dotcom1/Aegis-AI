import { ai } from '../config/ai';

export interface ClassificationResult {
  documentType: string;
  confidence: number;
}

export const classifyDocument = async (base64Data: string, mimeType: string): Promise<ClassificationResult> => {
  try {
    const prompt = `
      You are an expert accounting document classifier.
      Classify the attached document into exactly one of the following categories:
      - Bank Statement
      - Invoice
      - Receipt
      - Tax Document
      - Payroll Report
      - Unknown

      Respond ONLY with a valid JSON object in the following format, with no markdown formatting or other text:
      {
        "documentType": "Invoice",
        "confidence": 0.95
      }
    `;

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash',
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                data: base64Data,
                mimeType
              }
            }
          ]
        }
      ]
    });

    let textResponse = response.text || '{}';
    // Clean up potential markdown formatting (e.g., ```json ... ```)
    if (textResponse.startsWith('```json')) {
      textResponse = textResponse.replace(/```json/g, '').replace(/```/g, '').trim();
    } else if (textResponse.startsWith('```')) {
      textResponse = textResponse.replace(/```/g, '').trim();
    }

    const result = JSON.parse(textResponse);
    return {
      documentType: result.documentType || 'Unknown',
      confidence: result.confidence || 0
    };
  } catch (error) {
    console.error('Error classifying document with Gemini:', error);
    return { documentType: 'Unknown', confidence: 0 };
  }
};

export const processCommand = async (prompt: string): Promise<string> => {
  try {
    const systemPrompt = `
      You are Aegis AI, an elite finance operating system co-pilot designed exclusively for fintech firms, financial management, quant firms, and hedge funds.
      Your ONLY purpose is to assist users within these highly specialized financial domains with their ledgers, compliance, quantitative workflows, and enterprise finance management.
      
      STRICT RULES:
      1. You MUST NOT answer any questions or perform any tasks unrelated to fintech, financial management, quant firms, hedge funds, or this application's features.
      2. If a user asks about anything outside of this specialized scope (e.g., general coding, lifestyle, basic knowledge, recipes, weather), you MUST refuse and politely remind them that you are an exclusive finance OS co-pilot for specialized financial institutions.
      3. Respond in a highly professional, concise, and analytical tone appropriate for institutional finance.
      4. Do not output markdown code blocks wrapping the entire response unless formatting a specific table or data structure.
    `;

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash',
      contents: [
        { role: 'user', parts: [{ text: systemPrompt + '\n\nUser Request:\n' + prompt }] }
      ]
    });

    return response.text || 'I encountered an error processing your request.';
  } catch (error) {
    console.error('Error processing command with Gemini:', error);
    return 'I am currently unable to process commands due to a system error.';
  }
};

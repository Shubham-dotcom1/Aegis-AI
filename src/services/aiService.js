"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.classifyDocument = void 0;
const ai_1 = require("../config/ai");
const classifyDocument = async (base64Data, mimeType) => {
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
        const response = await ai_1.ai.models.generateContent({
            model: 'gemini-2.5-flash',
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
        }
        else if (textResponse.startsWith('```')) {
            textResponse = textResponse.replace(/```/g, '').trim();
        }
        const result = JSON.parse(textResponse);
        return {
            documentType: result.documentType || 'Unknown',
            confidence: result.confidence || 0
        };
    }
    catch (error) {
        console.error('Error classifying document with Gemini:', error);
        return { documentType: 'Unknown', confidence: 0 };
    }
};
exports.classifyDocument = classifyDocument;
//# sourceMappingURL=aiService.js.map
export interface ClassificationResult {
    documentType: string;
    confidence: number;
}
export declare const classifyDocument: (base64Data: string, mimeType: string) => Promise<ClassificationResult>;
//# sourceMappingURL=aiService.d.ts.map
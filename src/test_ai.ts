import { classifyDocument } from './services/aiService';

async function run() {
  const invoiceText = `
    INVOICE #9948
    Date: 2026-07-27
    From: Stark Industries
    To: Avengers HQ
    Amount Due: $15,000.00
    Description: Arc Reactor components
  `;
  const base64 = Buffer.from(invoiceText).toString('base64');
  console.log('Testing classifyDocument...');
  const res = await classifyDocument(base64, 'text/plain');
  console.log('Result:', res);
}

run();

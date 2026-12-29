import { GoogleGenAI } from '@google/genai';

function normalizeRef(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_.#]/g, '');
}

function parseDataUrl(dataUrl, fallbackMime) {
  const idx = String(dataUrl || '').indexOf(',');
  if (idx === -1) return null;
  const header = dataUrl.slice(0, idx);
  const base64 = dataUrl.slice(idx + 1);
  const mimeMatch = header.match(/data:([^;]+)/i);
  return {
    mimeType: mimeMatch?.[1] || fallbackMime || 'image/jpeg',
    data: base64,
  };
}

export async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configured: false,
        status: 'unverified',
        summary: 'AI receipt check not yet enabled (GEMINI_API_KEY not set in Netlify). Receipt saved for manual review.',
        checkedAt: new Date().toISOString(),
      }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Invalid JSON body' }),
    };
  }

  const { receiptDataUrl, mimeType, expectedAmount, paymentApp, typedReference } = body;
  const parsedFile = parseDataUrl(receiptDataUrl, mimeType);
  if (!parsedFile || !parsedFile.data) {
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Missing or invalid receiptDataUrl' }),
    };
  }

  // Optional comma-separated keywords for your clinic/account name (e.g. "BURGO,TERENCE,MEDNOTE")
  const recipientKeywords = (process.env.CLINIC_RECIPIENT_KEYWORDS || 'BURGO,MEDNOTE')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `You are verifying a Philippine payment receipt screenshot (GCash, Maya, or QR Ph / InstaPay bank transfer) for MedNote PH.
Extract the exact details visible on the receipt and return ONLY valid JSON matching this schema:
{
  "isReceipt": boolean,
  "paymentAppDetected": string | null,
  "extractedAmount": number | null,
  "extractedReference": string | null,
  "extractedRecipient": string | null,
  "extractedDateTime": string | null,
  "looksAlteredOrSuspicious": boolean,
  "notes": string
}
Rules:
- extractedAmount must be a plain number in PHP (e.g. 350, not "₱350.00").
- extractedReference must be the exact Transaction / Reference Number shown on the receipt, or null if not visible.
- extractedRecipient is the recipient name/account shown on the receipt, or null if not visible.
- If the image is NOT a payment receipt (e.g. blank photo, selfie, unrelated document), set isReceipt=false.`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: parsedFile.mimeType,
                data: parsedFile.data,
              },
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    });

    const rawText = response.text || '{}';
    let extracted = {};
    try {
      extracted = JSON.parse(rawText);
    } catch {
      extracted = {};
    }

    const flags = [];
    const checkedAt = new Date().toISOString();
    const normTyped = normalizeRef(typedReference);
    const normExtracted = normalizeRef(extracted.extractedReference);
    const amountNum =
      typeof extracted.extractedAmount === 'number' && !Number.isNaN(extracted.extractedAmount)
        ? extracted.extractedAmount
        : null;

    if (!extracted.isReceipt) {
      flags.push('Uploaded image does not appear to be a valid payment receipt.');
    }

    if (extracted.looksAlteredOrSuspicious) {
      flags.push('Receipt image shows signs of editing or suspicious formatting.');
    }

    if (amountNum === null) {
      flags.push('Could not read payment amount on receipt.');
    } else if (typeof expectedAmount === 'number' && amountNum < expectedAmount) {
      flags.push(
        `Amount mismatch: receipt shows ₱${amountNum.toLocaleString('en-PH')}, expected ₱${expectedAmount.toLocaleString('en-PH')}.`
      );
    }

    if (!normExtracted) {
      flags.push('Could not read Reference Number on receipt.');
    } else if (normTyped && normExtracted !== normTyped) {
      flags.push(
        `Reference mismatch: receipt shows "${extracted.extractedReference}", typed "${typedReference}".`
      );
    }

    if (extracted.extractedRecipient && recipientKeywords.length > 0) {
      const upperRecip = String(extracted.extractedRecipient).toUpperCase();
      const matchedKeyword = recipientKeywords.some((kw) => upperRecip.includes(kw));
      if (!matchedKeyword) {
        flags.push(
          `Recipient check: receipt shows "${extracted.extractedRecipient}" (verify this is your clinic account).`
        );
      }
    }

    const status = flags.length === 0 ? 'ai_verified' : 'ai_flagged';
    const summary =
      status === 'ai_verified'
        ? `AI matched ₱${amountNum} (${extracted.paymentAppDetected || paymentApp}) & Ref ${extracted.extractedReference}.`
        : `AI flagged ${flags.length} issue${flags.length === 1 ? '' : 's'} — please review receipt before issuing.`;

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configured: true,
        status,
        summary,
        extractedAmount: amountNum ?? undefined,
        extractedReference: extracted.extractedReference || undefined,
        extractedRecipient: extracted.extractedRecipient || undefined,
        extractedDateTime: extracted.extractedDateTime || undefined,
        flags,
        checkedAt,
        verifiedBy: 'gemini-2.5-flash',
      }),
    };
  } catch (err) {
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configured: true,
        status: 'unverified',
        summary: 'AI receipt check encountered an error — receipt saved for manual physician review.',
        flags: [],
        checkedAt: new Date().toISOString(),
      }),
    };
  }
}

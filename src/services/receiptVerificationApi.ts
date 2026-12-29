import type { PaymentApp, PaymentVerificationData } from '../types/mednote';

export interface VerifyReceiptPayload {
  receiptDataUrl: string;
  mimeType: string;
  expectedAmount: number;
  paymentApp: PaymentApp;
  typedReference: string;
}

/**
 * Calls the server-side Gemini Vision receipt verification function on Netlify.
 * Gracefully degrades to 'unverified' if the function or GEMINI_API_KEY is not yet configured.
 */
export async function verifyPaymentReceiptWithAI(
  payload: VerifyReceiptPayload
): Promise<PaymentVerificationData> {
  const checkedAt = new Date().toISOString();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 18_000);

  try {
    const res = await fetch('/.netlify/functions/verify-receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        status: 'unverified',
        summary: 'Automatic receipt check unavailable — receipt saved for physician verification.',
        checkedAt,
      };
    }

    const data = (await res.json()) as Partial<PaymentVerificationData> & {
      configured?: boolean;
    };

    if (data.configured === false || !data.status) {
      return {
        status: 'unverified',
        summary: data.summary || 'Receipt saved for physician verification.',
        checkedAt,
      };
    }

    return {
      status: data.status,
      summary: data.summary || 'AI receipt check completed.',
      extractedAmount:
        typeof data.extractedAmount === 'number' ? data.extractedAmount : undefined,
      extractedReference: data.extractedReference || undefined,
      extractedRecipient: data.extractedRecipient || undefined,
      extractedDateTime: data.extractedDateTime || undefined,
      flags: Array.isArray(data.flags) ? data.flags.slice(0, 8) : [],
      checkedAt: data.checkedAt || checkedAt,
      verifiedBy: data.verifiedBy || 'gemini-2.5-flash',
    };
  } catch {
    return {
      status: 'unverified',
      summary: 'Receipt saved for physician verification (AI pre-check timed out or offline).',
      checkedAt,
    };
  } finally {
    window.clearTimeout(timeout);
  }
}

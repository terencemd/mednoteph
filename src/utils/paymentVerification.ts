import type { PaymentApp } from '../types/mednote';

export interface PaymentRefValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

/**
 * Strips whitespace, hyphens, and punctuation and uppercases a payment reference
 * so "9041 8275 19032" and "9041-8275-19032" normalize to the same canonical key.
 */
export function normalizePaymentReference(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s\-_.#]/g, '');
}

const OBVIOUS_FAKE_REFS = new Set([
  '1234567890123',
  '123456789012',
  '0123456789012',
  '9876543210987',
  '1111111111111',
  '0000000000000',
  'ABCDEF123456',
  'TEST12345678',
]);

function isRepeatedSingleChar(value: string): boolean {
  return value.length > 0 && /^([A-Z0-9])\1+$/.test(value);
}

/**
 * Enforces realistic per-app Philippine payment reference formats to stop casual
 * invented IDs (like "123", "paid", "asdf") before submission.
 */
export function validatePaymentReference(
  app: PaymentApp,
  rawRef: string
): PaymentRefValidationResult {
  const normalized = normalizePaymentReference(rawRef);

  if (!normalized) {
    return {
      valid: false,
      normalized: '',
      error: 'Please enter your transaction reference number from your payment receipt.',
    };
  }

  if (isRepeatedSingleChar(normalized) || OBVIOUS_FAKE_REFS.has(normalized)) {
    return {
      valid: false,
      normalized,
      error: 'That does not look like a real payment reference number. Please enter the exact Reference No. shown on your receipt.',
    };
  }

  if (app === 'GCash') {
    if (!/^[0-9]{13}$/.test(normalized)) {
      return {
        valid: false,
        normalized,
        error: 'GCash Reference No. must be exactly 13 digits (e.g., 9041827519032).',
      };
    }
    return { valid: true, normalized };
  }

  if (app === 'Maya') {
    if (!/^[A-Z0-9]{12}$/.test(normalized)) {
      return {
        valid: false,
        normalized,
        error: 'Maya Reference ID must be 12 letters/numbers (e.g., 4F8A9C21B7E0).',
      };
    }
    return { valid: true, normalized };
  }

  // Bank Transfer (QR Ph / InstaPay / PESONet)
  if (!/^[A-Z0-9]{8,32}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: 'QR Ph / Bank Transfer reference number must be 8–32 letters or numbers.',
    };
  }

  return { valid: true, normalized };
}

export function getPaymentRefHint(app: PaymentApp): {
  placeholder: string;
  helper: string;
} {
  if (app === 'GCash') {
    return {
      placeholder: '13-digit GCash Ref No. (e.g., 9041827519032)',
      helper: 'Enter the exact 13-digit Ref No. from your GCash receipt (spaces are ignored).',
    };
  }
  if (app === 'Maya') {
    return {
      placeholder: '12-character Maya Reference ID (e.g., 4F8A9C21B7E0)',
      helper: 'Enter the 12-character Reference ID shown on your Maya transaction receipt.',
    };
  }
  return {
    placeholder: 'QR Ph / InstaPay Reference No. (8–32 characters)',
    helper: 'Enter the 8–32 character InstaPay / QR Ph reference number from your bank receipt.',
  };
}

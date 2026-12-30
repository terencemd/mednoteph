import { SERVICES, STORAGE_KEY } from '../config/mednoteConfig';
import type { MedNoteRequest, ServiceId, ServiceOption } from '../types/mednote';

/**
 * Generates a compact, mobile-friendly MedNote reference code:
 * MN-<6 base32 chars> (e.g. MN-48K9P2, ~1 billion combinations).
 */
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateReferenceId(existingIds: Set<string> = new Set()): string {
  let candidate = '';
  let attempts = 0;

  do {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let token = '';
    for (let i = 0; i < bytes.length; i++) {
      token += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
    }
    candidate = `MN-${token}`;
    attempts++;
  } while (existingIds.has(candidate) && attempts < 30);

  return candidate;
}

/**
 * Computes a deterministic 128-bit (32-char lowercase hex) patient release key
 * from the short Reference ID and normalized patient email using SHA-256.
 * Used as the Firestore document key for /patient_releases and /request_files
 * so short codes cannot be enumerated without the patient's email or magic link.
 */
export async function computeReleaseKey(
  requestId: string,
  email: string
): Promise<string> {
  const normalizedId = requestId.trim().toUpperCase().replace(/\s+/g, '');
  const normalizedEmail = email.trim().toLowerCase();
  const input = new TextEncoder().encode(`mednoteph:v1:${normalizedId}|${normalizedEmail}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', input);
  const hashBytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Builds a one-tap direct download link for a patient's document.
 */
export function buildPatientDownloadUrl(
  requestId: string,
  releaseKey?: string
): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://mednote.theideashelfph.com';
  const params = new URLSearchParams({ ref: requestId });
  if (releaseKey && /^[a-f0-9]{32,64}$/.test(releaseKey)) {
    params.set('key', releaseKey);
  }
  return `${origin}/?${params.toString()}`;
}

/**
 * Formats Philippine Peso cleanly.
 */
export function formatPhp(amount: number): string {
  return `₱${amount.toLocaleString('en-PH')}`;
}

/**
 * Formats ISO date strings into readable Philippine clinical format.
 */
export function formatClinicalDate(isoDate: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toLocaleDateString('en-PH', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function formatShortDateTime(isoDate: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toLocaleString('en-PH', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function getServiceById(serviceId: ServiceId): ServiceOption {
  if (serviceId === 'pregnancy_lab') {
    return SERVICES.find((s) => s.id === 'lab_request') ?? SERVICES[0];
  }
  return SERVICES.find((s) => s.id === serviceId) ?? SERVICES[0];
}

export function loadRequests(): MedNoteRequest[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveRequests(requests: MedNoteRequest[]): void {
  try {
    const slim = requests.map(
      ({
        patientLabResultFile: _p,
        uploadedSignedDocument: _u,
        paymentReceiptFile: _r,
        ...rest
      }) => {
        void _p;
        void _u;
        void _r;
        return rest;
      }
    );
    localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

/**
 * Builds a polite, ready-to-send patient release email for the Doctor Portal.
 */
export function buildReleaseEmail(req: MedNoteRequest): string {
  const physicianLine = req.doctorData?.physicianName
    ? `Reviewed by: ${req.doctorData.physicianName}${req.doctorData.credentials ? `, ${req.doctorData.credentials}` : ''}`
    : 'Reviewed by a PRC-licensed MedNote physician';
  const directLink = buildPatientDownloadUrl(req.id, req.releaseKey);

  return `Subject: MedNote Document Ready — Ref ${req.id}

Dear ${req.fullName},

Good day. Your ${req.serviceName} request (Reference ID: ${req.id}) has been reviewed and completed in writing by a licensed physician.

One-Tap Download Link (no typing needed):
${directLink}

You can also view or download your official signed PDF anytime by visiting our portal and entering Reference ID ${req.id} together with your email address.

Document Summary:
- Reference ID: ${req.id}
- Service: ${req.serviceName}
- ${physicianLine}

For document verification, recipients may confirm using Reference ID ${req.id} via this clinic email.

In accordance with the Data Privacy Act of 2012 (RA 10173), your temporary portal intake record will be purged after our standard retention window. Please save a copy of your PDF for your personal records.

Wishing you good health,
MedNote Online Medical Portal`;
}


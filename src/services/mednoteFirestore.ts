import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch,
  type Unsubscribe,
  type WriteBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  DoctorIssuanceData,
  LabRequestDetails,
  MedNoteRequest,
  PaymentVerificationData,
  PrenatalDetails,
  UploadedFileMeta,
  UploadedSignedDocument,
  VerifiedBankCredit,
} from '../types/mednote';
import {
  MAX_CHUNK_COUNT,
  MAX_SINGLE_DOC_DATA_URL_CHARS,
  splitDataUrlIntoChunks,
} from '../utils/fileCompression';
import { normalizePaymentReference } from '../utils/paymentVerification';
import { computeReleaseKey } from '../utils/dateAndId';

const REQUESTS_COLLECTION = 'requests';
const RELEASES_COLLECTION = 'patient_releases';
const FILES_COLLECTION = 'request_files';
const PATIENT_UPLOADS_COLLECTION = 'patient_uploads';
const PAYMENT_RECEIPTS_COLLECTION = 'payment_receipts';
const USED_REFS_COLLECTION = 'used_payment_refs';
const VERIFIED_CREDITS_COLLECTION = 'verified_credits';
const CHUNKS_SUBCOLLECTION = 'chunks';

function clampString(val: string | undefined, max: number): string {
  return (val ?? '').trim().slice(0, max);
}

function sanitizeLabRequest(labRequest?: LabRequestDetails): LabRequestDetails | undefined {
  if (!labRequest) return undefined;
  return {
    selectedLabs: (labRequest.selectedLabs ?? []).slice(0, 25).map((s) => String(s).slice(0, 140)),
  };
}

function sanitizePrenatal(prenatal?: PrenatalDetails): PrenatalDetails | undefined {
  if (!prenatal) return undefined;
  return {
    trimester: prenatal.trimester,
    lmpDate: clampString(prenatal.lmpDate, 20),
    aog: clampString(prenatal.aog, 60),
    selectedLabs: (prenatal.selectedLabs ?? []).slice(0, 20).map((s) => String(s).slice(0, 140)),
  };
}

function sanitizeDoctorData(doctorData?: DoctorIssuanceData): DoctorIssuanceData | undefined {
  if (!doctorData) return undefined;
  return {
    physicianName: clampString(doctorData.physicianName, 140),
    credentials: clampString(doctorData.credentials, 120),
    prcLicenseNumber: clampString(doctorData.prcLicenseNumber, 40),
    findingsOrAssessment: clampString(doctorData.findingsOrAssessment, 3000),
    recommendationsOrRemarks: clampString(doctorData.recommendationsOrRemarks, 3000),
    restDaysOrClearance: clampString(doctorData.restDaysOrClearance, 500),
    signatureMode: doctorData.signatureMode === 'typed' ? 'typed' : 'drawn',
    typedSignature: clampString(doctorData.typedSignature, 140),
    drawnSignatureDataUrl: (doctorData.drawnSignatureDataUrl ?? '').slice(0, 200000),
    issuedAt: clampString(doctorData.issuedAt, 40),
  };
}

function extractUploadedFileMeta(
  uploadedDoc?: UploadedSignedDocument,
  meta?: UploadedFileMeta
): UploadedFileMeta | undefined {
  const source = uploadedDoc ?? meta;
  if (!source) return undefined;
  return {
    fileName: clampString(source.fileName, 200) || 'document.pdf',
    mimeType: clampString(source.mimeType, 80) || 'application/pdf',
    uploadedAt: clampString(source.uploadedAt, 40) || new Date().toISOString(),
  };
}

/**
 * Stages a file write into a Firestore WriteBatch.
 * Files <= 840k chars use a single doc; larger PDFs/images (up to 5 MB)
 * are split across a /chunks subcollection under the parent doc.
 */
function stageBinaryFileWrite(
  batch: WriteBatch,
  collectionName: string,
  requestId: string,
  meta: UploadedFileMeta,
  dataUrl: string
): void {
  const cleanId = clampString(requestId, 32);
  const parentRef = doc(db, collectionName, cleanId);

  if (dataUrl.length <= MAX_SINGLE_DOC_DATA_URL_CHARS) {
    batch.set(parentRef, {
      requestId: cleanId,
      fileName: meta.fileName,
      mimeType: meta.mimeType,
      dataUrl,
      uploadedAt: meta.uploadedAt,
      updatedAt: serverTimestamp(),
    });
    return;
  }

  const chunks = splitDataUrlIntoChunks(dataUrl);
  if (chunks.length > MAX_CHUNK_COUNT) {
    throw new Error('File exceeds the 5 MB upload limit. Please upload a smaller file.');
  }

  batch.set(parentRef, {
    requestId: cleanId,
    fileName: meta.fileName,
    mimeType: meta.mimeType,
    dataUrl: '',
    chunkCount: chunks.length,
    uploadedAt: meta.uploadedAt,
    updatedAt: serverTimestamp(),
  });

  chunks.forEach((chunkData, index) => {
    const chunkRef = doc(db, collectionName, cleanId, CHUNKS_SUBCOLLECTION, String(index));
    batch.set(chunkRef, {
      requestId: cleanId,
      index,
      data: chunkData,
      updatedAt: serverTimestamp(),
    });
  });
}

/**
 * Queues deletion of any existing chunk documents under a file parent doc.
 */
async function stageDeleteFileChunks(
  batch: WriteBatch,
  collectionName: string,
  requestId: string
): Promise<void> {
  try {
    const chunksQuery = query(
      collection(db, collectionName, requestId, CHUNKS_SUBCOLLECTION),
      limit(MAX_CHUNK_COUNT + 4)
    );
    const snap = await getDocs(chunksQuery);
    snap.docs.forEach((d) => batch.delete(d.ref));
  } catch {
    // Ignore if subcollection does not exist or has no chunks
  }
}

/**
 * Reads a stored file (handling both single-doc and chunked formats).
 */
async function readStoredBinaryFile(
  collectionName: string,
  requestId: string,
  fallbackName: string
): Promise<UploadedSignedDocument | null> {
  const snap = await getDoc(doc(db, collectionName, requestId));
  if (!snap.exists()) return null;

  const data = snap.data();
  const chunkCount = typeof data.chunkCount === 'number' ? data.chunkCount : 0;
  let dataUrl = String(data.dataUrl ?? '');

  if (chunkCount > 0) {
    const chunksQuery = query(
      collection(db, collectionName, requestId, CHUNKS_SUBCOLLECTION),
      orderBy('index', 'asc'),
      limit(MAX_CHUNK_COUNT)
    );
    const chunkSnap = await getDocs(chunksQuery);
    dataUrl = chunkSnap.docs.map((d) => String(d.data().data ?? '')).join('');
  }

  return {
    fileName: String(data.fileName ?? fallbackName),
    mimeType: String(data.mimeType ?? 'application/pdf'),
    dataUrl,
    uploadedAt: String(data.uploadedAt ?? ''),
  };
}

function sanitizePaymentVerification(
  verification?: PaymentVerificationData
): PaymentVerificationData | undefined {
  if (!verification) return undefined;
  const allowedStatuses = new Set([
    'unverified',
    'ai_verified',
    'ai_flagged',
    'bank_verified',
    'manual_verified',
  ]);
  const status = allowedStatuses.has(verification.status)
    ? verification.status
    : 'unverified';
  const result: PaymentVerificationData = {
    status,
    summary: clampString(verification.summary, 400),
    checkedAt: clampString(verification.checkedAt, 40) || new Date().toISOString(),
  };
  if (typeof verification.extractedAmount === 'number' && !Number.isNaN(verification.extractedAmount)) {
    result.extractedAmount = verification.extractedAmount;
  }
  if (verification.extractedReference) {
    result.extractedReference = clampString(verification.extractedReference, 80);
  }
  if (verification.extractedRecipient) {
    result.extractedRecipient = clampString(verification.extractedRecipient, 140);
  }
  if (verification.extractedDateTime) {
    result.extractedDateTime = clampString(verification.extractedDateTime, 80);
  }
  if (Array.isArray(verification.flags) && verification.flags.length > 0) {
    result.flags = verification.flags.slice(0, 8).map((f) => clampString(String(f), 200));
  }
  if (verification.verifiedBy) {
    result.verifiedBy = clampString(verification.verifiedBy, 80);
  }
  return result;
}

const RELEASE_KEY_PATTERN = /^[a-f0-9]{32,64}$/;

export async function resolveReleaseKey(
  req: Pick<MedNoteRequest, 'id' | 'email' | 'releaseKey'>
): Promise<string> {
  if (req.releaseKey && RELEASE_KEY_PATTERN.test(req.releaseKey)) {
    return req.releaseKey;
  }
  return computeReleaseKey(req.id, req.email || 'walkin@clinic.local');
}

function buildRequestDocPayload(
  req: MedNoteRequest,
  includeServerCreateTime: boolean,
  isPatientCreate: boolean,
  releaseKey: string
) {
  const labRequest = sanitizeLabRequest(req.labRequest);
  const labResultFileMeta = extractUploadedFileMeta(
    req.patientLabResultFile,
    req.labResultFileMeta
  );
  const paymentReceiptMeta = extractUploadedFileMeta(
    req.paymentReceiptFile,
    req.paymentReceiptMeta
  );
  const paymentVerification = sanitizePaymentVerification(req.paymentVerification);
  const prenatal = sanitizePrenatal(req.prenatal);
  const doctorData = sanitizeDoctorData(req.doctorData);
  const uploadedFileMeta = extractUploadedFileMeta(
    req.uploadedSignedDocument,
    req.uploadedFileMeta
  );

  const paymentRef = isPatientCreate
    ? normalizePaymentReference(req.paymentReferenceNumber)
    : clampString(req.paymentReferenceNumber, 100);

  const payload: Record<string, unknown> = {
    id: clampString(req.id, 32),
    releaseKey,
    createdAt: clampString(req.createdAt, 40),
    updatedAt: serverTimestamp(),
    serviceId: req.serviceId,
    serviceName: clampString(req.serviceName, 80),
    fee: req.fee,
    fullName: clampString(req.fullName, 140),
    ageSex: clampString(req.ageSex, 40),
    email: clampString(req.email, 160),
    mobileNumber: clampString(req.mobileNumber, 40),
    clinicalNotes: clampString(req.clinicalNotes, 3000),
    paymentApp: req.paymentApp,
    paymentReferenceNumber: paymentRef,
    privacyConsentAccepted: Boolean(req.privacyConsentAccepted),
    status: req.status,
  };

  if (includeServerCreateTime) {
    payload.createdAtServer = serverTimestamp();
  }
  if (labRequest) {
    payload.labRequest = labRequest;
  }
  if (labResultFileMeta) {
    payload.labResultFileMeta = labResultFileMeta;
  }
  if (paymentReceiptMeta) {
    payload.paymentReceiptMeta = paymentReceiptMeta;
  }
  if (!isPatientCreate && paymentVerification) {
    payload.paymentVerification = paymentVerification;
  }
  if (prenatal) {
    payload.prenatal = prenatal;
  }
  if (!isPatientCreate && doctorData) {
    payload.doctorData = doctorData;
  }
  if (!isPatientCreate && uploadedFileMeta) {
    payload.uploadedFileMeta = uploadedFileMeta;
  }

  return payload;
}

function buildReleaseDocPayload(
  req: MedNoteRequest,
  includeServerCreateTime: boolean,
  isPatientCreate: boolean,
  releaseKey: string
) {
  const labRequest = sanitizeLabRequest(req.labRequest);
  const labResultFileMeta = extractUploadedFileMeta(
    req.patientLabResultFile,
    req.labResultFileMeta
  );
  const prenatal = sanitizePrenatal(req.prenatal);
  const doctorData = sanitizeDoctorData(req.doctorData);
  const uploadedFileMeta = extractUploadedFileMeta(
    req.uploadedSignedDocument,
    req.uploadedFileMeta
  );

  const payload: Record<string, unknown> = {
    id: clampString(req.id, 32),
    releaseKey,
    createdAt: clampString(req.createdAt, 40),
    updatedAt: serverTimestamp(),
    serviceId: req.serviceId,
    serviceName: clampString(req.serviceName, 80),
    fee: req.fee,
    fullName: clampString(req.fullName, 140),
    ageSex: clampString(req.ageSex, 40),
    clinicalNotes: clampString(req.clinicalNotes, 3000),
    status: req.status,
  };

  if (includeServerCreateTime) {
    payload.createdAtServer = serverTimestamp();
  }
  if (labRequest) {
    payload.labRequest = labRequest;
  }
  if (labResultFileMeta) {
    payload.labResultFileMeta = labResultFileMeta;
  }
  if (prenatal) {
    payload.prenatal = prenatal;
  }
  if (!isPatientCreate && doctorData) {
    payload.doctorData = doctorData;
  }
  if (!isPatientCreate && uploadedFileMeta) {
    payload.uploadedFileMeta = uploadedFileMeta;
  }

  return payload;
}

function mapDocToMedNoteRequest(data: Record<string, unknown>): MedNoteRequest {
  return {
    id: String(data.id ?? ''),
    releaseKey: typeof data.releaseKey === 'string' ? data.releaseKey : undefined,
    createdAt: String(data.createdAt ?? ''),
    serviceId: (data.serviceId as MedNoteRequest['serviceId']) ?? 'medcert',
    serviceName: String(data.serviceName ?? ''),
    fee: Number(data.fee ?? 350),
    fullName: String(data.fullName ?? ''),
    ageSex: String(data.ageSex ?? ''),
    email: String(data.email ?? ''),
    mobileNumber: String(data.mobileNumber ?? ''),
    clinicalNotes: String(data.clinicalNotes ?? ''),
    labRequest: data.labRequest as LabRequestDetails | undefined,
    labResultFileMeta: data.labResultFileMeta as UploadedFileMeta | undefined,
    prenatal: data.prenatal as PrenatalDetails | undefined,
    paymentApp: (data.paymentApp as MedNoteRequest['paymentApp']) ?? 'GCash',
    paymentReferenceNumber: String(data.paymentReferenceNumber ?? ''),
    paymentReceiptMeta: data.paymentReceiptMeta as UploadedFileMeta | undefined,
    paymentVerification: data.paymentVerification as PaymentVerificationData | undefined,
    privacyConsentAccepted: Boolean(data.privacyConsentAccepted ?? true),
    status: (data.status as MedNoteRequest['status']) ?? 'Pending Review',
    doctorData: data.doctorData as DoctorIssuanceData | undefined,
    uploadedFileMeta: data.uploadedFileMeta as UploadedFileMeta | undefined,
  };
}

/**
 * Custom error thrown when a patient tries to reuse an already-submitted payment reference.
 */
export class DuplicatePaymentReferenceError extends Error {
  constructor() {
    super(
      'This payment reference number has already been used for another request. Please double-check your receipt or submit a new payment.'
    );
    this.name = 'DuplicatePaymentReferenceError';
  }
}

/**
 * Patient submission: writes /requests/{id}, /patient_releases/{id},
 * /used_payment_refs/{normalizedRef} (atomic duplicate-ref lock),
 * /payment_receipts/{id} (+ chunks), and (when provided for Lab Result Interpretation)
 * /patient_uploads/{id} (+ chunks) atomically.
 */
export async function submitPatientRequestToCloud(req: MedNoteRequest): Promise<string> {
  const path = `${REQUESTS_COLLECTION}/${req.id}`;
  const normalizedRef = normalizePaymentReference(req.paymentReferenceNumber);
  try {
    const releaseKey = await resolveReleaseKey(req);
    const batch = writeBatch(db);
    const reqRef = doc(db, REQUESTS_COLLECTION, req.id);
    const relRef = doc(db, RELEASES_COLLECTION, releaseKey);

    batch.set(reqRef, buildRequestDocPayload(req, true, true, releaseKey));
    batch.set(relRef, buildReleaseDocPayload(req, true, true, releaseKey));

    if (normalizedRef.length >= 8 && normalizedRef.length <= 64) {
      const usedRefDoc = doc(db, USED_REFS_COLLECTION, normalizedRef);
      batch.set(usedRefDoc, {
        normalizedRef,
        requestId: clampString(req.id, 32),
        paymentApp: req.paymentApp,
        createdAtServer: serverTimestamp(),
      });
    }

    if (req.paymentReceiptFile) {
      const receiptMeta = extractUploadedFileMeta(
        req.paymentReceiptFile,
        req.paymentReceiptMeta
      );
      if (receiptMeta) {
        stageBinaryFileWrite(
          batch,
          PAYMENT_RECEIPTS_COLLECTION,
          req.id,
          receiptMeta,
          req.paymentReceiptFile.dataUrl
        );
      }
    }

    if (req.serviceId === 'lab_interpretation' && req.patientLabResultFile) {
      const meta = extractUploadedFileMeta(req.patientLabResultFile, req.labResultFileMeta);
      if (meta) {
        stageBinaryFileWrite(
          batch,
          PATIENT_UPLOADS_COLLECTION,
          req.id,
          meta,
          req.patientLabResultFile.dataUrl
        );
      }
    }

    await batch.commit();
    return releaseKey;
  } catch (error) {
    const code = (error as { code?: string })?.code ?? '';
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (
      (code === 'permission-denied' || msg.includes('permission') || msg.includes('already exists')) &&
      normalizedRef.length >= 8
    ) {
      throw new DuplicatePaymentReferenceError();
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

/**
 * Fetches an uploaded signed PDF/image file for a given request ID (reassembling chunks if needed).
 */
export async function fetchRequestSignedFile(
  requestId: string
): Promise<UploadedSignedDocument | null> {
  const path = `${FILES_COLLECTION}/${requestId}`;
  try {
    return await readStoredBinaryFile(FILES_COLLECTION, requestId, 'signed-certificate.pdf');
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Admin-only: fetches a patient-uploaded laboratory result file (reassembling chunks if needed).
 */
export async function fetchPatientLabResultFile(
  requestId: string
): Promise<UploadedSignedDocument | null> {
  const path = `${PATIENT_UPLOADS_COLLECTION}/${requestId}`;
  try {
    return await readStoredBinaryFile(PATIENT_UPLOADS_COLLECTION, requestId, 'lab-result.pdf');
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Admin-only: fetches a patient-uploaded payment receipt screenshot/PDF (reassembling chunks if needed).
 */
export async function fetchPaymentReceiptFile(
  requestId: string
): Promise<UploadedSignedDocument | null> {
  const path = `${PAYMENT_RECEIPTS_COLLECTION}/${requestId}`;
  try {
    return await readStoredBinaryFile(PAYMENT_RECEIPTS_COLLECTION, requestId, 'payment-receipt.jpg');
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Admin-only: looks up a confirmed incoming bank/GCash email credit by payment reference number.
 */
export async function lookupVerifiedBankCredit(
  paymentReferenceNumber: string
): Promise<VerifiedBankCredit | null> {
  const normalized = normalizePaymentReference(paymentReferenceNumber);
  if (normalized.length < 6) return null;
  const path = `${VERIFIED_CREDITS_COLLECTION}/${normalized}`;
  try {
    const snap = await getDoc(doc(db, VERIFIED_CREDITS_COLLECTION, normalized));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      normalizedRef: String(data.normalizedRef ?? normalized),
      rawRef: String(data.rawRef ?? normalized),
      amount: Number(data.amount ?? 0),
      source: String(data.source ?? 'Bank / E-Wallet Email'),
      receivedAt: String(data.receivedAt ?? ''),
      emailSubject: data.emailSubject ? String(data.emailSubject) : undefined,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Admin-only: updates the paymentVerification object on /requests/{id}.
 */
export async function updateRequestPaymentVerification(
  requestId: string,
  verification: PaymentVerificationData
): Promise<void> {
  const path = `${REQUESTS_COLLECTION}/${requestId}`;
  try {
    const safe = sanitizePaymentVerification(verification);
    if (!safe) return;
    await updateDoc(doc(db, REQUESTS_COLLECTION, requestId), {
      paymentVerification: safe,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Patient one-tap lookup using the 128-bit releaseKey from a magic download link.
 */
export async function lookupPatientReleaseByKey(
  releaseKey: string
): Promise<MedNoteRequest | null> {
  const cleanKey = releaseKey.trim().toLowerCase();
  if (!RELEASE_KEY_PATTERN.test(cleanKey)) {
    return null;
  }

  const path = `${RELEASES_COLLECTION}/${cleanKey}`;
  try {
    const snap = await getDoc(doc(db, RELEASES_COLLECTION, cleanKey));
    if (!snap.exists()) return null;
    const req = mapDocToMedNoteRequest(snap.data() as Record<string, unknown>);
    req.releaseKey = cleanKey;

    if (req.status === 'Issued' && req.uploadedFileMeta) {
      const signedFile = await fetchRequestSignedFile(cleanKey);
      if (signedFile) {
        req.uploadedSignedDocument = signedFile;
      }
    }

    return req;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

/**
 * Patient cross-device lookup by short Reference ID (e.g., MN-48K9P2 or 48K9P2)
 * verified with the patient's email address (derives the 128-bit releaseKey).
 */
export async function lookupPatientReleaseByIdAndEmail(
  referenceId: string,
  email: string
): Promise<MedNoteRequest | null> {
  const rawClean = referenceId.trim().toUpperCase().replace(/\s+/g, '');
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(rawClean) || !cleanEmail.includes('@')) {
    return null;
  }

  const candidates = rawClean.startsWith('MN-')
    ? [rawClean]
    : [`MN-${rawClean}`, rawClean];

  for (const candidateId of candidates) {
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(candidateId)) continue;
    const key = await computeReleaseKey(candidateId, cleanEmail);
    const found = await lookupPatientReleaseByKey(key);
    if (found) return found;
  }

  return null;
}

/**
 * Refreshes locally cached patient requests against Firestore patient_releases (max 5).
 */
export async function refreshLocalRequestsFromCloud(
  localRequests: MedNoteRequest[]
): Promise<MedNoteRequest[]> {
  if (localRequests.length === 0) return [];
  const targets = localRequests.slice(0, 5);
  const refreshed = await Promise.all(
    targets.map(async (item) => {
      try {
        const key = await resolveReleaseKey(item);
        const cloud = await lookupPatientReleaseByKey(key);
        return cloud
          ? {
              ...item,
              releaseKey: key,
              status: cloud.status,
              labRequest: cloud.labRequest ?? item.labRequest,
              labResultFileMeta: cloud.labResultFileMeta ?? item.labResultFileMeta,
              prenatal: cloud.prenatal ?? item.prenatal,
              doctorData: cloud.doctorData ?? item.doctorData,
              uploadedFileMeta: cloud.uploadedFileMeta,
              uploadedSignedDocument: cloud.uploadedSignedDocument,
            }
          : item;
      } catch {
        return item;
      }
    })
  );
  return [...refreshed, ...localRequests.slice(5)];
}

/**
 * Live queue subscription for authenticated Doctor Portal admins (bounded to 100 docs).
 */
export function subscribeDoctorRequests(
  onData: (requests: MedNoteRequest[]) => void,
  onError: (error: unknown) => void
): Unsubscribe {
  const path = REQUESTS_COLLECTION;
  const q = query(
    collection(db, REQUESTS_COLLECTION),
    orderBy('createdAtServer', 'desc'),
    limit(100)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) =>
        mapDocToMedNoteRequest(d.data() as Record<string, unknown>)
      );
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped);
      }
    }
  );
}

/**
 * Admin update: updates /requests/{id}, /patient_releases/{releaseKey}, and /request_files/{releaseKey} (+ chunks) atomically.
 */
export async function saveDoctorUpdateToCloud(
  updated: MedNoteRequest,
  fileChange: 'keep' | 'upsert' | 'remove' = 'keep'
): Promise<string> {
  const path = `${REQUESTS_COLLECTION}/${updated.id}`;
  try {
    const releaseKey = await resolveReleaseKey(updated);
    const batch = writeBatch(db);
    const reqRef = doc(db, REQUESTS_COLLECTION, updated.id);
    const relRef = doc(db, RELEASES_COLLECTION, releaseKey);
    const fileRef = doc(db, FILES_COLLECTION, releaseKey);

    const labRequest = sanitizeLabRequest(updated.labRequest);
    const prenatal = sanitizePrenatal(updated.prenatal);
    const doctorData = sanitizeDoctorData(updated.doctorData);
    const meta = extractUploadedFileMeta(updated.uploadedSignedDocument, updated.uploadedFileMeta);

    const reqUpdate: Record<string, unknown> = {
      status: updated.status,
      releaseKey,
      updatedAt: serverTimestamp(),
      ...(labRequest ? { labRequest } : {}),
      ...(prenatal ? { prenatal } : {}),
      ...(doctorData ? { doctorData } : {}),
    };

    const relUpdate: Record<string, unknown> = {
      status: updated.status,
      updatedAt: serverTimestamp(),
      ...(labRequest ? { labRequest } : {}),
      ...(prenatal ? { prenatal } : {}),
      ...(doctorData ? { doctorData } : {}),
    };

    if (fileChange === 'upsert' && updated.uploadedSignedDocument && meta) {
      await stageDeleteFileChunks(batch, FILES_COLLECTION, releaseKey);
      reqUpdate.uploadedFileMeta = meta;
      relUpdate.uploadedFileMeta = meta;
      stageBinaryFileWrite(
        batch,
        FILES_COLLECTION,
        releaseKey,
        meta,
        updated.uploadedSignedDocument.dataUrl
      );
    } else if (fileChange === 'remove') {
      await stageDeleteFileChunks(batch, FILES_COLLECTION, releaseKey);
      reqUpdate.uploadedFileMeta = deleteField();
      relUpdate.uploadedFileMeta = deleteField();
      batch.delete(fileRef);
    }

    batch.update(reqRef, reqUpdate);
    batch.update(relRef, relUpdate);

    await batch.commit();
    return releaseKey;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Admin batch creation for quick upload or loading sample records.
 */
export async function createDoctorRecordsBatch(records: MedNoteRequest[]): Promise<MedNoteRequest[]> {
  if (records.length === 0) return [];
  const path = REQUESTS_COLLECTION;
  try {
    const batch = writeBatch(db);
    const enriched: MedNoteRequest[] = [];
    for (const record of records) {
      const cleanId = clampString(record.id, 32);
      const releaseKey = await resolveReleaseKey({ ...record, id: cleanId });
      const safeRecord: MedNoteRequest = { ...record, id: cleanId, releaseKey };
      enriched.push(safeRecord);
      const reqRef = doc(db, REQUESTS_COLLECTION, cleanId);
      const relRef = doc(db, RELEASES_COLLECTION, releaseKey);

      batch.set(reqRef, buildRequestDocPayload(safeRecord, true, false, releaseKey));
      batch.set(relRef, buildReleaseDocPayload(safeRecord, true, false, releaseKey));

      if (safeRecord.uploadedSignedDocument) {
        const meta = extractUploadedFileMeta(safeRecord.uploadedSignedDocument);
        if (meta) {
          stageBinaryFileWrite(
            batch,
            FILES_COLLECTION,
            releaseKey,
            meta,
            safeRecord.uploadedSignedDocument.dataUrl
          );
        }
      }
    }
    await batch.commit();
    return enriched;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Admin permanent purge: deletes /requests/{id}, /patient_releases/{releaseKey},
 * /request_files/{releaseKey} (+ chunks), /patient_uploads/{id} (+ chunks),
 * and /payment_receipts/{id} (+ chunks).
 */
export async function deleteDoctorRequestFromCloud(
  requestId: string,
  releaseKey?: string
): Promise<void> {
  const path = `${REQUESTS_COLLECTION}/${requestId}`;
  const relKey = releaseKey && RELEASE_KEY_PATTERN.test(releaseKey) ? releaseKey : requestId;
  try {
    const batch = writeBatch(db);
    await stageDeleteFileChunks(batch, FILES_COLLECTION, relKey);
    await stageDeleteFileChunks(batch, PATIENT_UPLOADS_COLLECTION, requestId);
    await stageDeleteFileChunks(batch, PAYMENT_RECEIPTS_COLLECTION, requestId);
    batch.delete(doc(db, REQUESTS_COLLECTION, requestId));
    batch.delete(doc(db, RELEASES_COLLECTION, relKey));
    batch.delete(doc(db, FILES_COLLECTION, relKey));
    batch.delete(doc(db, PATIENT_UPLOADS_COLLECTION, requestId));
    batch.delete(doc(db, PAYMENT_RECEIPTS_COLLECTION, requestId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// Keep unused import check satisfied
void deleteDoc;

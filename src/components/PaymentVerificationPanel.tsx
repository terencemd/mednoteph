import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ExternalLink,
  FileDown,
  Loader2,
  Receipt,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { formatFirebaseQuotaOrPermissionMessage } from '../firebase';
import {
  fetchPaymentReceiptFile,
  lookupVerifiedBankCredit,
  updateRequestPaymentVerification,
} from '../services/mednoteFirestore';
import { verifyPaymentReceiptWithAI } from '../services/receiptVerificationApi';
import type {
  MedNoteRequest,
  PaymentVerificationData,
  PaymentVerificationStatus,
  UploadedSignedDocument,
} from '../types/mednote';
import { formatPhp } from '../utils/dateAndId';
import { downloadDataUrlFile, openDataUrlInNewTab } from '../utils/pdfDownload';

interface PaymentVerificationPanelProps {
  request: MedNoteRequest;
  onVerificationUpdated?: (verification: PaymentVerificationData) => void;
}

export function getPaymentBadgeMeta(status?: PaymentVerificationStatus): {
  label: string;
  classes: string;
} {
  switch (status) {
    case 'bank_verified':
      return {
        label: 'Bank Email Verified',
        classes: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'manual_verified':
      return {
        label: 'Payment Verified',
        classes: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'ai_verified':
      return {
        label: 'AI Receipt Matched',
        classes: 'bg-sky-50 text-sky-700 border-sky-200',
      };
    case 'ai_flagged':
      return {
        label: 'AI Flagged — Check Receipt',
        classes: 'bg-amber-50 text-amber-800 border-amber-300',
      };
    default:
      return {
        label: 'Payment Unverified',
        classes: 'bg-slate-100 text-slate-600 border-slate-200',
      };
  }
}

export function PaymentVerificationPanel({
  request,
  onVerificationUpdated,
}: PaymentVerificationPanelProps) {
  const [receiptFile, setReceiptFile] = useState<UploadedSignedDocument | null>(null);
  const [loadingReceipt, setLoadingReceipt] = useState(false);
  const [checkingBank, setCheckingBank] = useState(false);
  const [checkingAi, setCheckingAi] = useState(false);
  const [markingManual, setMarkingManual] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [localVerification, setLocalVerification] = useState<PaymentVerificationData | undefined>(
    request.paymentVerification
  );

  useEffect(() => {
    setLocalVerification(request.paymentVerification);
    setStatusMessage('');
    setErrorMessage('');
    setReceiptFile(null);

    let cancelled = false;

    const loadAndAutoCheck = async () => {
      let loadedReceipt: UploadedSignedDocument | null = null;
      if (request.paymentReceiptMeta) {
        setLoadingReceipt(true);
        try {
          loadedReceipt = await fetchPaymentReceiptFile(request.id);
          if (!cancelled) {
            setReceiptFile(loadedReceipt);
          }
        } catch (err) {
          if (!cancelled) {
            setErrorMessage(formatFirebaseQuotaOrPermissionMessage(err));
          }
        } finally {
          if (!cancelled) {
            setLoadingReceipt(false);
          }
        }
      }

      // Only auto-check when the request is still unverified
      const currentStatus = request.paymentVerification?.status ?? 'unverified';
      if (cancelled || currentStatus !== 'unverified') {
        return;
      }

      // 1. Check confirmed bank/GCash email credits first (instant, authoritative)
      try {
        const credit = await lookupVerifiedBankCredit(request.paymentReferenceNumber);
        if (!cancelled && credit) {
          const next: PaymentVerificationData =
            credit.amount >= request.fee
              ? {
                  status: 'bank_verified',
                  summary: `Auto-matched incoming ${credit.source} credit of ${formatPhp(credit.amount)} (Ref ${credit.rawRef}).`,
                  extractedAmount: credit.amount,
                  extractedReference: credit.rawRef,
                  extractedDateTime: credit.receivedAt,
                  flags: [],
                  checkedAt: new Date().toISOString(),
                  verifiedBy: 'gmail_auto_matcher',
                }
              : {
                  status: 'ai_flagged',
                  summary: `Bank credit found (${credit.source}), but ${formatPhp(credit.amount)} is below required ${formatPhp(request.fee)}.`,
                  extractedAmount: credit.amount,
                  extractedReference: credit.rawRef,
                  extractedDateTime: credit.receivedAt,
                  flags: [
                    `Underpaid: bank email shows ${formatPhp(credit.amount)}, expected ${formatPhp(request.fee)}.`,
                  ],
                  checkedAt: new Date().toISOString(),
                  verifiedBy: 'gmail_auto_matcher',
                };
          await updateRequestPaymentVerification(request.id, next);
          if (!cancelled) {
            setLocalVerification(next);
            onVerificationUpdated?.(next);
          }
          return;
        }
      } catch {
        // Non-fatal: continue to AI receipt pre-check
      }

      // 2. If no bank email credit yet and receipt is uploaded, run Gemini AI receipt check
      if (!cancelled && loadedReceipt) {
        setCheckingAi(true);
        try {
          const aiResult = await verifyPaymentReceiptWithAI({
            receiptDataUrl: loadedReceipt.dataUrl,
            mimeType: loadedReceipt.mimeType,
            expectedAmount: request.fee,
            paymentApp: request.paymentApp,
            typedReference: request.paymentReferenceNumber,
          });
          if (!cancelled && aiResult.status !== 'unverified') {
            await updateRequestPaymentVerification(request.id, aiResult);
            setLocalVerification(aiResult);
            onVerificationUpdated?.(aiResult);
          }
        } catch {
          // Graceful fallback — physician can still click Re-run AI Check or verify manually
        } finally {
          if (!cancelled) {
            setCheckingAi(false);
          }
        }
      }
    };

    void loadAndAutoCheck();

    return () => {
      cancelled = true;
    };
  }, [request.id]);

  const badge = getPaymentBadgeMeta(localVerification?.status);

  const commitVerification = async (next: PaymentVerificationData) => {
    await updateRequestPaymentVerification(request.id, next);
    setLocalVerification(next);
    onVerificationUpdated?.(next);
  };

  const handleCheckBankCredits = async () => {
    setErrorMessage('');
    setStatusMessage('');
    setCheckingBank(true);
    try {
      const credit = await lookupVerifiedBankCredit(request.paymentReferenceNumber);
      if (!credit) {
        setStatusMessage(
          `No matching incoming bank/GCash email credit found yet for Ref ${request.paymentReferenceNumber}.`
        );
        return;
      }

      if (credit.amount < request.fee) {
        const flagged: PaymentVerificationData = {
          status: 'ai_flagged',
          summary: `Bank credit found (${credit.source}), but amount ${formatPhp(credit.amount)} is less than required ${formatPhp(request.fee)}.`,
          extractedAmount: credit.amount,
          extractedReference: credit.rawRef,
          extractedDateTime: credit.receivedAt,
          flags: [
            `Underpaid: bank email shows ${formatPhp(credit.amount)}, expected ${formatPhp(request.fee)}.`,
          ],
          checkedAt: new Date().toISOString(),
          verifiedBy: 'gmail_auto_matcher',
        };
        await commitVerification(flagged);
        return;
      }

      const verified: PaymentVerificationData = {
        status: 'bank_verified',
        summary: `Matched incoming ${credit.source} email credit of ${formatPhp(credit.amount)} (Ref ${credit.rawRef}).`,
        extractedAmount: credit.amount,
        extractedReference: credit.rawRef,
        extractedDateTime: credit.receivedAt,
        flags: [],
        checkedAt: new Date().toISOString(),
        verifiedBy: 'gmail_auto_matcher',
      };
      await commitVerification(verified);
      setStatusMessage('Matched confirmed incoming bank/GCash email credit!');
    } catch (err) {
      setErrorMessage(formatFirebaseQuotaOrPermissionMessage(err));
    } finally {
      setCheckingBank(false);
    }
  };

  const handleRunAiCheck = async () => {
    if (!receiptFile) {
      setErrorMessage('No uploaded payment receipt image found for this request.');
      return;
    }
    setErrorMessage('');
    setStatusMessage('');
    setCheckingAi(true);
    try {
      const result = await verifyPaymentReceiptWithAI({
        receiptDataUrl: receiptFile.dataUrl,
        mimeType: receiptFile.mimeType,
        expectedAmount: request.fee,
        paymentApp: request.paymentApp,
        typedReference: request.paymentReferenceNumber,
      });
      await commitVerification(result);
      setStatusMessage(result.summary);
    } catch (err) {
      setErrorMessage(formatFirebaseQuotaOrPermissionMessage(err));
    } finally {
      setCheckingAi(false);
    }
  };

  const handleMarkManualVerified = async () => {
    setErrorMessage('');
    setStatusMessage('');
    setMarkingManual(true);
    try {
      const verified: PaymentVerificationData = {
        status: 'manual_verified',
        summary: `Manually verified by physician (${request.paymentApp} Ref ${request.paymentReferenceNumber}, ${formatPhp(request.fee)}).`,
        extractedAmount: request.fee,
        extractedReference: request.paymentReferenceNumber,
        flags: [],
        checkedAt: new Date().toISOString(),
        verifiedBy: 'physician_manual',
      };
      await commitVerification(verified);
      setStatusMessage('Marked as Payment Verified.');
    } catch (err) {
      setErrorMessage(formatFirebaseQuotaOrPermissionMessage(err));
    } finally {
      setMarkingManual(false);
    }
  };

  const isVerified =
    localVerification?.status === 'bank_verified' ||
    localVerification?.status === 'manual_verified' ||
    localVerification?.status === 'ai_verified';

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-xs space-y-3">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[#181d25]">
            Payment Verification:{' '}
            <span className="font-mono-tabular text-[#d92140]">{formatPhp(request.fee)}</span>{' '}
            via {request.paymentApp}
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.classes}`}
          >
            {isVerified ? (
              <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            ) : localVerification?.status === 'ai_flagged' ? (
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Receipt className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{badge.label}</span>
          </span>
        </div>
        <span className="font-mono-tabular font-semibold text-[#181d25]">
          Ref #: {request.paymentReferenceNumber}
        </span>
      </div>

      {/* Verification Summary & Flags */}
      {localVerification?.summary && (
        <div
          className={`rounded-lg border px-3 py-2 text-[11px] space-y-1 ${
            localVerification.status === 'ai_flagged'
              ? 'border-amber-200 bg-amber-50 text-amber-900'
              : isVerified
                ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                : 'border-slate-200 bg-white text-slate-700'
          }`}
        >
          <p className="font-medium">{localVerification.summary}</p>
          {localVerification.extractedRecipient && (
            <p className="text-[10px] opacity-85">
              Receipt Recipient: <strong>{localVerification.extractedRecipient}</strong>
              {localVerification.extractedDateTime ? ` · ${localVerification.extractedDateTime}` : ''}
            </p>
          )}
          {localVerification.flags && localVerification.flags.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-[11px] font-medium text-amber-900">
              {localVerification.flags.map((flag, i) => (
                <li key={i}>{flag}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={checkingBank}
          onClick={handleCheckBankCredits}
          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#181d25] hover:bg-slate-50 disabled:opacity-60"
        >
          {checkingBank ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#d92140]" aria-hidden="true" />
          ) : (
            <Building2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
          )}
          <span>Check Bank Email Credits</span>
        </button>

        {receiptFile && (
          <button
            type="button"
            disabled={checkingAi}
            onClick={handleRunAiCheck}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#181d25] hover:bg-slate-50 disabled:opacity-60"
          >
            {checkingAi ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#d92140]" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 text-sky-600" aria-hidden="true" />
            )}
            <span>Re-run AI Receipt Check</span>
          </button>
        )}

        {localVerification?.status !== 'manual_verified' &&
          localVerification?.status !== 'bank_verified' && (
            <button
              type="button"
              disabled={markingManual}
              onClick={handleMarkManualVerified}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            >
              {markingManual ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>Mark Payment Verified</span>
            </button>
          )}
      </div>

      {statusMessage && (
        <p className="text-[11px] font-medium text-emerald-700">{statusMessage}</p>
      )}
      {errorMessage && (
        <p role="alert" className="text-[11px] font-medium text-rose-600">
          {errorMessage}
        </p>
      )}

      {/* Uploaded Payment Receipt Preview */}
      {request.paymentReceiptMeta && (
        <div className="border-t border-slate-200 pt-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[#181d25]">
              Payment Receipt: <span className="font-normal text-slate-600">{request.paymentReceiptMeta.fileName}</span>
            </span>
            {receiptFile && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadDataUrlFile(
                      receiptFile.dataUrl,
                      receiptFile.fileName,
                      receiptFile.mimeType
                    )
                  }
                  className="inline-flex items-center gap-1 font-semibold text-[#d92140] hover:underline"
                >
                  <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => openDataUrlInNewTab(receiptFile.dataUrl, receiptFile.mimeType)}
                  className="inline-flex items-center gap-1 font-medium text-slate-700 hover:underline"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Open Full Size</span>
                </button>
              </div>
            )}
          </div>

          {loadingReceipt && (
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#d92140]" aria-hidden="true" />
              <span>Loading payment receipt screenshot...</span>
            </div>
          )}

          {receiptFile?.mimeType.startsWith('image/') && (
            <div className="rounded-lg border border-slate-200 bg-white p-2 text-center">
              <img
                src={receiptFile.dataUrl}
                alt={`Payment receipt for ${request.fullName}`}
                className="mx-auto max-h-64 w-auto rounded object-contain"
              />
            </div>
          )}
        </div>
      )}

      {/* Patient Clinical Notes */}
      <div className="border-t border-slate-200 pt-2 text-slate-700">
        <span className="font-semibold text-[#181d25]">Patient Notes: </span>
        <span className="whitespace-pre-line">{request.clinicalNotes}</span>
      </div>
    </div>
  );
}

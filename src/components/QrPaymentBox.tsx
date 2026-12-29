import { useRef, useState, type ChangeEvent } from 'react';
import { CheckCircle2, ImageUp, Loader2, QrCode, ShieldCheck, Trash2 } from 'lucide-react';
import { PAYMENT_APPS, QR_PAYMENT_IMAGE_PATH } from '../config/mednoteConfig';
import type { PaymentApp, UploadedSignedDocument } from '../types/mednote';
import { formatPhp } from '../utils/dateAndId';
import { prepareSignedCertificateFile } from '../utils/fileCompression';
import { getPaymentRefHint, validatePaymentReference } from '../utils/paymentVerification';

interface QrPaymentBoxProps {
  selectedServiceName: string;
  fee: number;
  paymentApp: PaymentApp;
  referenceNumber: string;
  receiptFile: UploadedSignedDocument | null;
  onPaymentAppChange: (app: PaymentApp) => void;
  onReferenceNumberChange: (ref: string) => void;
  onReceiptFileChange: (file: UploadedSignedDocument | null) => void;
}

export function QrPaymentBox({
  selectedServiceName,
  fee,
  paymentApp,
  referenceNumber,
  receiptFile,
  onPaymentAppChange,
  onReferenceNumberChange,
  onReceiptFileChange,
}: QrPaymentBoxProps) {
  const [qrImageError, setQrImageError] = useState(false);
  const [isProcessingReceipt, setIsProcessingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refHint = getPaymentRefHint(paymentApp);
  const refCheck =
    referenceNumber.trim().length > 0
      ? validatePaymentReference(paymentApp, referenceNumber)
      : null;

  const handleReceiptSelect = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setReceiptError('');
    setIsProcessingReceipt(true);
    try {
      const prepared = await prepareSignedCertificateFile(file);
      onReceiptFileChange(prepared);
    } catch (err) {
      setReceiptError(
        err instanceof Error ? err.message : 'Could not read receipt screenshot. Please try again.'
      );
    } finally {
      setIsProcessingReceipt(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-6 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3.5">
        <div>
          <h3 className="text-base font-bold text-[#181d25]">Payment</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Scan QR to pay · {selectedServiceName}
          </p>
        </div>
        <div className="inline-flex items-baseline gap-1.5 rounded-xl bg-[#d92140] px-3.5 py-2 text-white whitespace-nowrap shrink-0">
          <span className="text-sm font-bold font-mono-tabular">
            {formatPhp(fee)}
          </span>
          <span className="text-[11px] font-medium opacity-90">Total Fee</span>
        </div>
      </div>

      {/* Centered QR Frame with viewfinder corners — displays ONLY QR code + MedNote */}
      <div className="flex flex-col items-center justify-center">
        <div className="relative rounded-2xl border border-slate-200/80 bg-[#fbfbfc] p-4 sm:p-5">
          {/* Viewfinder corner marks */}
          <span className="pointer-events-none absolute left-2 top-2 h-4 w-4 rounded-tl-lg border-l-2 border-t-2 border-slate-300" aria-hidden="true" />
          <span className="pointer-events-none absolute right-2 top-2 h-4 w-4 rounded-tr-lg border-r-2 border-t-2 border-slate-300" aria-hidden="true" />
          <span className="pointer-events-none absolute bottom-2 left-2 h-4 w-4 rounded-bl-lg border-b-2 border-l-2 border-slate-300" aria-hidden="true" />
          <span className="pointer-events-none absolute bottom-2 right-2 h-4 w-4 rounded-br-lg border-b-2 border-r-2 border-slate-300" aria-hidden="true" />

          {!qrImageError ? (
            <img
              src={QR_PAYMENT_IMAGE_PATH}
              alt="MedNote payment QR code"
              referrerPolicy="no-referrer"
              onError={() => setQrImageError(true)}
              className="h-44 w-44 sm:h-48 sm:w-48 rounded-lg object-contain bg-white"
            />
          ) : (
            <div
              className="flex h-44 w-44 flex-col items-center justify-center rounded-lg border border-dashed border-[#fecdd6] bg-[#fff1f3] p-3"
              aria-label="MedNote QR Code"
            >
              <QrCode className="h-16 w-16 text-[#d92140]" aria-hidden="true" />
              <span className="mt-1.5 text-[11px] font-semibold text-[#be1936]">
                QR Code
              </span>
            </div>
          )}
        </div>
        <div className="mt-2.5 text-sm font-bold tracking-tight text-[#181d25]">
          MedNote
        </div>
      </div>

      {/* Segmented Payment App selector */}
      <div className="space-y-4">
        <div>
          <span className="block text-xs font-semibold text-[#181d25] mb-1.5">
            Payment App Used <span className="text-[#d92140]">*</span>
          </span>
          <div
            className="grid grid-cols-1 gap-1.5 rounded-xl bg-slate-100 p-1 sm:grid-cols-3"
            role="radiogroup"
            aria-label="Payment App Used"
          >
            {PAYMENT_APPS.map((app) => {
              const selected = paymentApp === app;
              const shortLabel = app === 'Bank Transfer (QR Ph)' ? 'QR Ph / Bank' : app;
              return (
                <button
                  key={app}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => onPaymentAppChange(app)}
                  className={`min-h-[40px] rounded-lg px-3 py-2 text-xs font-semibold transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d92140] ${
                    selected
                      ? 'bg-white text-[#181d25] shadow-xs'
                      : 'text-slate-600 hover:text-[#181d25]'
                  }`}
                >
                  {shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label
            htmlFor="payment-ref"
            className="block text-xs font-semibold text-[#181d25] mb-1.5"
          >
            Transaction Reference Number <span className="text-[#d92140]">*</span>
          </label>
          <input
            id="payment-ref"
            type="text"
            inputMode={paymentApp === 'GCash' ? 'numeric' : 'text'}
            required
            maxLength={60}
            value={referenceNumber}
            onChange={(e) => onReferenceNumberChange(e.target.value)}
            placeholder={refHint.placeholder}
            className={`w-full min-h-[46px] rounded-xl border bg-[#fbfbfc] px-3.5 py-2 text-sm text-[#181d25] font-mono-tabular placeholder:font-sans placeholder:text-slate-400 transition-colors focus:bg-white focus:outline-none focus:ring-2 ${
              refCheck && !refCheck.valid
                ? 'border-rose-300 focus:border-rose-500 focus:ring-rose-500/20'
                : refCheck?.valid
                  ? 'border-emerald-300 focus:border-emerald-500 focus:ring-emerald-500/20'
                  : 'border-slate-200 focus:border-[#d92140] focus:ring-[#d92140]/20'
            }`}
          />
          {refCheck && !refCheck.valid ? (
            <p className="mt-1.5 text-[11px] font-medium text-rose-600">
              {refCheck.error}
            </p>
          ) : refCheck?.valid ? (
            <p className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Valid {paymentApp} reference format</span>
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
              {refHint.helper}
            </p>
          )}
        </div>

        {/* Mandatory Payment Receipt Screenshot Upload */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="payment-receipt-upload"
              className="block text-xs font-semibold text-[#181d25]"
            >
              Upload Payment Receipt Screenshot <span className="text-[#d92140]">*</span>
            </label>
            <span className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-500">
              <ShieldCheck className="h-3 w-3 text-emerald-600" aria-hidden="true" />
              Auto-verified &amp; private
            </span>
          </div>

          <input
            ref={fileInputRef}
            id="payment-receipt-upload"
            type="file"
            accept="image/*,application/pdf"
            onChange={handleReceiptSelect}
            className="sr-only"
          />

          {!receiptFile ? (
            <button
              type="button"
              disabled={isProcessingReceipt}
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-slate-300 bg-[#fbfbfc] px-4 py-3 text-center transition-colors hover:border-[#d92140] hover:bg-[#fff5f7] disabled:opacity-60"
            >
              {isProcessingReceipt ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin text-[#d92140]" aria-hidden="true" />
                  <span className="text-xs font-semibold text-[#181d25]">
                    Preparing receipt image...
                  </span>
                </>
              ) : (
                <>
                  <ImageUp className="h-5 w-5 text-[#d92140]" aria-hidden="true" />
                  <span className="text-xs font-semibold text-[#181d25]">
                    Tap to upload GCash / Maya / Bank receipt screenshot
                  </span>
                  <span className="text-[11px] text-slate-500">
                    JPG, PNG, WEBP, or PDF (max 5 MB) · Must show exact amount &amp; Reference No.
                  </span>
                </>
              )}
            </button>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3">
              <div className="flex items-center gap-3 min-w-0">
                {receiptFile.mimeType.startsWith('image/') ? (
                  <img
                    src={receiptFile.dataUrl}
                    alt="Uploaded payment receipt preview"
                    className="h-12 w-12 shrink-0 rounded-lg border border-emerald-200 object-cover bg-white"
                  />
                ) : (
                  <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-emerald-200 bg-white text-xs font-bold text-emerald-700">
                    PDF
                  </span>
                )}
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#181d25]">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                    <span className="truncate">{receiptFile.fileName}</span>
                  </div>
                  <p className="text-[11px] text-slate-600">
                    Receipt attached for automated payment verification
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Change
                </button>
                <button
                  type="button"
                  onClick={() => onReceiptFileChange(null)}
                  aria-label="Remove payment receipt"
                  className="rounded-lg border border-rose-200 bg-white p-1.5 text-rose-600 hover:bg-rose-50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {receiptError && (
            <p role="alert" className="text-[11px] font-medium text-rose-600">
              {receiptError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

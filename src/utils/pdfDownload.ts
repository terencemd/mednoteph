import { jsPDF } from 'jspdf';
import {
  CLINIC_INFO,
  CLINIC_LOGO_PATH,
  MEDNOTE_LOGO_PATH,
  OFFICIAL_SERVICE_DISCLAIMERS,
} from '../config/mednoteConfig';
import type { DoctorIssuanceData, MedNoteRequest } from '../types/mednote';
import { formatClinicalDate, getServiceById } from './dateAndId';

const CRIMSON: [number, number, number] = [217, 33, 64];
const INK: [number, number, number] = [24, 29, 37];
const SLATE_700: [number, number, number] = [51, 65, 85];
const SLATE_500: [number, number, number] = [100, 116, 139];
const BORDER_SLATE: [number, number, number] = [226, 232, 240];
const SURFACE_BG: [number, number, number] = [251, 251, 252];

/**
 * Converts a base64 or UTF-8 data URL into a real Blob so mobile browsers
 * (iOS Safari, Android Chrome, in-app WebViews) can download/open it reliably.
 */
export function dataUrlToBlob(dataUrl: string, fallbackMimeType = 'application/pdf'): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    return new Blob([dataUrl], { type: fallbackMimeType });
  }

  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+)/i);
  const mimeType = mimeMatch?.[1] || fallbackMimeType;
  const isBase64 = /;base64/i.test(header);

  if (!isBase64) {
    return new Blob([decodeURIComponent(body)], { type: mimeType });
  }

  const binary = atob(body);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * Checks whether the current browser supports native file sharing (iOS/Android share sheet).
 */
export function canShareFiles(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return false;
  }
  if (typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    const probe = new File(['ok'], 'probe.pdf', { type: 'application/pdf' });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

/**
 * Triggers a reliable file download from a Blob across desktop and mobile browsers.
 */
export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // Keep the Blob URL alive long enough for iOS Safari / Android Chrome download managers
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

/**
 * Uses the native mobile Share Sheet ("Save to Files", Messenger, Email, etc.) when available,
 * falling back to a direct Blob download.
 */
export async function shareOrDownloadBlob(
  blob: Blob,
  fileName: string,
  title = 'MedNote Document'
): Promise<'shared' | 'downloaded'> {
  if (canShareFiles()) {
    try {
      const file = new File([blob], fileName, {
        type: blob.type || 'application/pdf',
      });
      await navigator.share({
        title,
        files: [file],
      });
      return 'shared';
    } catch (err) {
      // If the user explicitly cancelled the share sheet, do not force a fallback download
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'shared';
      }
    }
  }

  triggerBlobDownload(blob, fileName);
  return 'downloaded';
}

/**
 * Downloads an uploaded signed PDF/image stored as a data URL using a Blob URL.
 */
export function downloadDataUrlFile(
  dataUrl: string,
  fileName: string,
  mimeType?: string
): void {
  const blob = dataUrlToBlob(dataUrl, mimeType || 'application/pdf');
  triggerBlobDownload(blob, fileName);
}

/**
 * Shares (on mobile) or downloads an uploaded signed PDF/image stored as a data URL.
 */
export async function shareDataUrlFile(
  dataUrl: string,
  fileName: string,
  mimeType?: string,
  title?: string
): Promise<'shared' | 'downloaded'> {
  const blob = dataUrlToBlob(dataUrl, mimeType || 'application/pdf');
  return shareOrDownloadBlob(blob, fileName, title || fileName);
}

/**
 * Opens a data URL file in a new browser tab via a Blob URL (works on mobile PDF viewers
 * where <iframe src="data:application/pdf..."> renders blank).
 */
export function openDataUrlInNewTab(dataUrl: string, mimeType?: string): void {
  const blob = dataUrlToBlob(dataUrl, mimeType || 'application/pdf');
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) {
    // Popup blocked on mobile — fall back to direct download
    triggerBlobDownload(blob, mimeType?.startsWith('image/') ? 'mednote-document.png' : 'mednote-document.pdf');
  }
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

interface LoadedImage {
  dataUrl: string;
  format: 'PNG' | 'JPEG';
  width: number;
  height: number;
}

/**
 * Loads an image URL or data URL onto an offscreen canvas so jsPDF can embed it cleanly
 * without crashing on WebP/relative paths or broken assets.
 */
async function loadImageForPdf(src: string): Promise<LoadedImage | null> {
  if (!src) return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = src;
    });

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) return null;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);

    const pngDataUrl = canvas.toDataURL('image/png');
    return {
      dataUrl: pngDataUrl,
      format: 'PNG',
      width,
      height,
    };
  } catch {
    return null;
  }
}

export function buildDocumentFileName(
  request: MedNoteRequest,
  mode: 'draft' | 'official'
): string {
  const safeId = request.id.replace(/[^A-Za-z0-9_-]/g, '');
  const safeName = request.fullName
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = mode === 'official' ? 'Official' : 'Draft';
  return `MedNote-${safeId}${safeName ? `-${safeName}` : ''}-${suffix}.pdf`;
}

/**
 * Generates a clean, print-ready A4 PDF for any MedNote document (Medical Certificate,
 * Fit-to-Work Clearance, Lab Request, or Lab Result Interpretation) so patients and
 * doctors can download a real PDF file directly on phones and desktops.
 */
export async function buildDocumentPdfBlob(
  request: MedNoteRequest,
  mode: 'draft' | 'official',
  doctorDataOverride?: DoctorIssuanceData
): Promise<Blob> {
  const service = getServiceById(request.serviceId);
  const doctorData = doctorDataOverride ?? request.doctorData;
  const isOfficial = mode === 'official';
  const displayDate =
    isOfficial && doctorData?.issuedAt
      ? formatClinicalDate(doctorData.issuedAt)
      : formatClinicalDate(request.createdAt);

  const isLabRequest =
    request.serviceId === 'lab_request' || request.serviceId === 'pregnancy_lab';
  const isLabInterpretation = request.serviceId === 'lab_interpretation';
  const selectedLabs =
    request.labRequest?.selectedLabs ?? request.prenatal?.selectedLabs ?? [];

  const [clinicLogo, mednoteLogo, signatureImg] = await Promise.all([
    loadImageForPdf(CLINIC_LOGO_PATH),
    loadImageForPdf(MEDNOTE_LOGO_PATH),
    isOfficial && doctorData?.signatureMode === 'drawn' && doctorData.drawnSignatureDataUrl
      ? loadImageForPdf(doctorData.drawnSignatureDataUrl)
      : Promise.resolve(null),
  ]);

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 16;
  const contentWidth = pageWidth - marginX * 2;
  const bottomLimit = pageHeight - 18;
  let y = 16;

  const ensureSpace = (neededMm: number) => {
    if (y + neededMm > bottomLimit) {
      doc.addPage();
      y = 18;
    }
  };

  // --- Letterhead ---
  const headerStartY = y;
  let leftTextX = marginX;

  if (clinicLogo) {
    const logoSize = 11;
    doc.addImage(clinicLogo.dataUrl, clinicLogo.format, marginX, headerStartY, logoSize, logoSize);
    leftTextX = marginX + logoSize + 3.5;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(...INK);
  doc.text(CLINIC_INFO.clinicName, leftTextX, headerStartY + 4.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(...SLATE_500);
  doc.text('Powered by', leftTextX, headerStartY + 9);

  if (mednoteLogo) {
    const targetH = 3.8;
    const targetW = (mednoteLogo.width / mednoteLogo.height) * targetH;
    doc.addImage(
      mednoteLogo.dataUrl,
      mednoteLogo.format,
      leftTextX + 16,
      headerStartY + 6.2,
      targetW,
      targetH
    );
  } else {
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...CRIMSON);
    doc.text(CLINIC_INFO.brandName, leftTextX + 16, headerStartY + 9);
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(...SLATE_500);
  doc.text(CLINIC_INFO.subtitle, marginX, headerStartY + 15.5);
  if (isOfficial) {
    doc.text(
      'Republic of the Philippines · Asynchronous Written Clinical Review',
      marginX,
      headerStartY + 19.5
    );
  }

  // Right side metadata
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(...INK);
  doc.text(service.shortTitle, pageWidth - marginX, headerStartY + 4.5, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...SLATE_500);
  doc.text(`Ref. ${request.id}`, pageWidth - marginX, headerStartY + 9.2, { align: 'right' });
  doc.text(`Date: ${displayDate}`, pageWidth - marginX, headerStartY + 13.8, { align: 'right' });

  y = headerStartY + (isOfficial ? 23 : 19);
  doc.setDrawColor(...BORDER_SLATE);
  doc.setLineWidth(0.35);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 7;

  // --- Centered Document Title ---
  if (!isOfficial) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...CRIMSON);
    doc.text('UNVERIFIED PATIENT DRAFT · FOR REFERENCE ONLY', pageWidth / 2, y, {
      align: 'center',
    });
    y += 5;
  }

  doc.setFont('times', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(...INK);
  doc.text(service.documentTitle, pageWidth / 2, y, { align: 'center' });
  y += 3.5;

  doc.setDrawColor(...CRIMSON);
  doc.setLineWidth(0.9);
  doc.line(pageWidth / 2 - 14, y, pageWidth / 2 + 14, y);
  y += 8;

  // --- Helper: Key-Value Table ---
  const drawTable = (rows: Array<[string, string]>) => {
    const labelW = 46;
    const valueW = contentWidth - labelW - 6;
    const lineHeight = 4.6;

    const prepared = rows.map(([label, value]) => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      const lines = doc.splitTextToSize(value || '—', valueW) as string[];
      const rowH = Math.max(8, lines.length * lineHeight + 4.5);
      return { label, lines, rowH };
    });

    const totalH = prepared.reduce((acc, r) => acc + r.rowH, 0);
    ensureSpace(totalH + 4);

    doc.setFillColor(...SURFACE_BG);
    doc.setDrawColor(...BORDER_SLATE);
    doc.setLineWidth(0.3);
    doc.roundedRect(marginX, y, contentWidth, totalH, 2.5, 2.5, 'FD');

    let rowY = y;
    prepared.forEach((row, idx) => {
      if (idx > 0) {
        doc.setDrawColor(...BORDER_SLATE);
        doc.setLineWidth(0.25);
        doc.line(marginX, rowY, marginX + contentWidth, rowY);
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(...SLATE_500);
      doc.text(row.label.toUpperCase(), marginX + 3.5, rowY + 5.2);

      doc.setFont('helvetica', idx === 0 ? 'bold' : 'normal');
      doc.setFontSize(9.5);
      doc.setTextColor(...INK);
      doc.text(row.lines, marginX + labelW, rowY + 5.2, { lineHeightFactor: 1.35 });

      rowY += row.rowH;
    });

    y += totalH + 6;
  };

  // --- Helper: Section Block ---
  const drawSection = (heading: string, body: string, boxed = false) => {
    const cleanBody = body.trim();
    if (!cleanBody) return;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    const padX = boxed ? 4 : 0;
    const lines = doc.splitTextToSize(cleanBody, contentWidth - padX * 2) as string[];
    const textH = lines.length * 4.8;
    const blockH = 5.5 + textH + (boxed ? 7 : 3);
    ensureSpace(blockH);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...SLATE_700);
    doc.text(heading.toUpperCase(), marginX, y);
    y += 3.5;

    if (boxed) {
      const boxH = textH + 6;
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(...BORDER_SLATE);
      doc.setLineWidth(0.3);
      doc.roundedRect(marginX, y, contentWidth, boxH, 2, 2, 'FD');

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(...INK);
      doc.text(lines, marginX + padX, y + 5.2, { lineHeightFactor: 1.35 });
      y += boxH + 5;
    } else {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(...INK);
      doc.text(lines, marginX, y + 3.5, { lineHeightFactor: 1.35 });
      y += textH + 5;
    }
  };

  // --- Helper: Paragraph ---
  const drawParagraph = (text: string, font: 'helvetica' | 'times' = 'helvetica', size = 10) => {
    doc.setFont(font, 'normal');
    doc.setFontSize(size);
    doc.setTextColor(...INK);
    const lines = doc.splitTextToSize(text, contentWidth) as string[];
    const h = lines.length * (size * 0.48);
    ensureSpace(h + 3);
    doc.text(lines, marginX, y, { lineHeightFactor: 1.4 });
    y += h + 4;
  };

  // --- Body ---
  if (isOfficial) {
    drawTable([
      ['Patient Name', request.fullName],
      ['Age / Sex', request.ageSex],
      ['Contact', `${request.mobileNumber} · ${request.email}`],
      ['Date Issued', displayDate],
    ]);

    if (isLabRequest) {
      ensureSpace(14);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(...SLATE_700);
      doc.text('REQUESTED LABORATORY & DIAGNOSTIC EXAMINATIONS', marginX, y);
      y += 5;

      if (selectedLabs.length > 0) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9.5);
        doc.setTextColor(...INK);
        selectedLabs.forEach((lab, idx) => {
          const itemLines = doc.splitTextToSize(`${idx + 1}. ${lab}`, contentWidth - 4) as string[];
          ensureSpace(itemLines.length * 4.5 + 1.5);
          doc.text(itemLines, marginX + 2, y, { lineHeightFactor: 1.3 });
          y += itemLines.length * 4.5 + 1.2;
        });
        y += 3;
      } else {
        drawParagraph('See clinical indication / physician remarks below.');
      }

      if (doctorData?.findingsOrAssessment) {
        drawSection('Clinical Indication / Impression', doctorData.findingsOrAssessment, true);
      }
      if (doctorData?.recommendationsOrRemarks) {
        drawSection('Preparation & Physician Remarks', doctorData.recommendationsOrRemarks, false);
      }
    } else if (isLabInterpretation) {
      drawParagraph(
        `This typewritten laboratory result interpretation was prepared asynchronously by a PRC-licensed physician (no face-to-face visit or video consultation conducted) based on the submitted results and clinical history of ${request.fullName}.`
      );

      if (selectedLabs.length > 0) {
        ensureSpace(12);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(...SLATE_700);
        doc.text('REVIEWED LABORATORY / DIAGNOSTIC CATEGORIES', marginX, y);
        y += 4.8;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9.5);
        doc.setTextColor(...INK);
        selectedLabs.forEach((lab) => {
          const itemLines = doc.splitTextToSize(`• ${lab}`, contentWidth - 4) as string[];
          ensureSpace(itemLines.length * 4.5 + 1);
          doc.text(itemLines, marginX + 2, y, { lineHeightFactor: 1.3 });
          y += itemLines.length * 4.5 + 1;
        });
        y += 3;
      }

      drawSection(
        'Summary of Findings / Key Lab Values',
        doctorData?.findingsOrAssessment?.trim() || 'Pending physician typewritten interpretation.',
        true
      );
      if (doctorData?.restDaysOrClearance?.trim()) {
        drawSection('Overall Interpretation Status', doctorData.restDaysOrClearance, true);
      }
      if (doctorData?.recommendationsOrRemarks?.trim()) {
        drawSection(
          'Clinical Explanation, Recommendations & Next Steps',
          doctorData.recommendationsOrRemarks,
          false
        );
      }
    } else {
      drawParagraph('To Whom It May Concern:', 'times', 10.5);
      drawParagraph(
        `This is to certify that ${request.fullName} (${request.ageSex}) underwent a written clinical assessment via MedNote on ${displayDate} based on submitted clinical history and symptom evaluation.`
      );

      drawSection(
        'Clinical Findings / Impression',
        doctorData?.findingsOrAssessment?.trim() || 'Pending physician clinical impression.',
        true
      );

      if (doctorData?.restDaysOrClearance?.trim()) {
        drawSection(
          request.serviceId === 'fit_to_work'
            ? 'Medical Clearance Statement'
            : 'Work / School Recommendation',
          doctorData.restDaysOrClearance,
          true
        );
      }

      if (doctorData?.recommendationsOrRemarks?.trim()) {
        drawSection('Recommendations & Remarks', doctorData.recommendationsOrRemarks, false);
      }
    }

    // --- Official Service Disclaimer ---
    const disclaimerText = `DISCLAIMER: ${OFFICIAL_SERVICE_DISCLAIMERS[request.serviceId]}`;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    const discLines = doc.splitTextToSize(disclaimerText, contentWidth - 7) as string[];
    const discH = discLines.length * 3.5 + 5.5;
    ensureSpace(discH + 34);

    doc.setFillColor(...SURFACE_BG);
    doc.setDrawColor(...BORDER_SLATE);
    doc.setLineWidth(0.25);
    doc.roundedRect(marginX, y, contentWidth, discH, 2, 2, 'FD');
    doc.setTextColor(...SLATE_700);
    doc.text(discLines, marginX + 3.5, y + 4.3, { lineHeightFactor: 1.35 });
    y += discH + 6;
  } else {
    // Draft Mode
    drawParagraph('To whom it may concern:', 'helvetica', 10);
    drawParagraph(
      isLabInterpretation
        ? 'This summarizes your submitted laboratory result interpretation request. A PRC-licensed physician will review your results in writing (no video call required) and issue your final report.'
        : 'This is to summarize the submitted online request for written medical evaluation by a PRC-licensed physician. Final clinical wording is confirmed upon verification.'
    );

    const draftRows: Array<[string, string]> = [
      ['Patient Name', request.fullName],
      ['Age / Sex', request.ageSex],
    ];
    if (isLabInterpretation && request.labResultFileMeta) {
      draftRows.push([
        'Uploaded Lab File',
        `${request.labResultFileMeta.fileName} (securely attached for physician review)`,
      ]);
    }
    draftRows.push([
      isLabInterpretation ? 'Notes / Lab Values' : 'Purpose / Notes',
      request.clinicalNotes || 'No additional notes provided.',
    ]);
    draftRows.push(['Date Requested', displayDate]);
    drawTable(draftRows);

    if ((isLabRequest || isLabInterpretation) && selectedLabs.length > 0) {
      ensureSpace(12);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(...INK);
      doc.text(
        isLabInterpretation
          ? `Submitted Lab Categories (${selectedLabs.length})`
          : `Selected General Medicine Lab Panel (${selectedLabs.length})`,
        marginX,
        y
      );
      y += 4.8;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(...SLATE_700);
      selectedLabs.forEach((lab) => {
        const itemLines = doc.splitTextToSize(`• ${lab}`, contentWidth - 4) as string[];
        ensureSpace(itemLines.length * 4.3 + 1);
        doc.text(itemLines, marginX + 2, y, { lineHeightFactor: 1.3 });
        y += itemLines.length * 4.3 + 1;
      });
      y += 4;
    }
  }

  // --- Signature Footer ---
  ensureSpace(32);
  doc.setDrawColor(...BORDER_SLATE);
  doc.setLineWidth(0.35);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 6;

  if (isOfficial) {
    const verifyText = `Issued electronically via MedNote following written clinical evaluation. Verify authenticity via ${CLINIC_INFO.verificationEmail} using Reference ID ${request.id}.`;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...SLATE_500);
    const verifyLines = doc.splitTextToSize(verifyText, 78) as string[];
    doc.text(verifyLines, marginX, y + 10, { lineHeightFactor: 1.35 });

    const sigBoxW = 68;
    const sigRightX = pageWidth - marginX;
    const sigLeftX = sigRightX - sigBoxW;

    if (signatureImg) {
      const maxH = 14;
      const maxW = 48;
      let drawW = (signatureImg.width / signatureImg.height) * maxH;
      let drawH = maxH;
      if (drawW > maxW) {
        drawW = maxW;
        drawH = (signatureImg.height / signatureImg.width) * maxW;
      }
      doc.addImage(
        signatureImg.dataUrl,
        signatureImg.format,
        sigRightX - drawW,
        y + (maxH - drawH),
        drawW,
        drawH
      );
    } else if (doctorData?.typedSignature?.trim()) {
      doc.setFont('times', 'italic');
      doc.setFontSize(13);
      doc.setTextColor(...INK);
      doc.text(doctorData.typedSignature.trim(), sigRightX, y + 11, { align: 'right' });
    } else {
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(8.5);
      doc.setTextColor(...SLATE_500);
      doc.text('Physician signature pending', sigRightX, y + 11, { align: 'right' });
    }

    doc.setDrawColor(...INK);
    doc.setLineWidth(0.4);
    doc.line(sigLeftX, y + 15.5, sigRightX, y + 15.5);

    const physicianLine = `${doctorData?.physicianName?.trim() || 'Attending Physician Name'}${
      doctorData?.credentials?.trim() ? `, ${doctorData.credentials.trim()}` : ''
    }`;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(...INK);
    doc.text(physicianLine, sigRightX, y + 20, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(...SLATE_700);
    doc.text(
      `PRC License No.: ${doctorData?.prcLicenseNumber?.trim() || 'Pending'}`,
      sigRightX,
      y + 24.5,
      { align: 'right' }
    );
  } else {
    const colW = (contentWidth - 10) / 3;
    const labels = ['Attending Physician Name', 'Signature', 'PRC License Number'];
    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(0.3);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...SLATE_500);
    labels.forEach((label, i) => {
      const x1 = marginX + i * (colW + 5);
      doc.line(x1, y + 8, x1 + colW, y + 8);
      doc.text(label, x1 + colW / 2, y + 12.5, { align: 'center' });
    });
  }

  return doc.output('blob');
}

/**
 * Generates and directly downloads the MedNote PDF (works on iOS, Android, and desktop).
 */
export async function downloadDocumentPdf(
  request: MedNoteRequest,
  mode: 'draft' | 'official',
  doctorDataOverride?: DoctorIssuanceData
): Promise<void> {
  const blob = await buildDocumentPdfBlob(request, mode, doctorDataOverride);
  const fileName = buildDocumentFileName(request, mode);
  triggerBlobDownload(blob, fileName);
}

/**
 * Generates and shares (on mobile) or downloads the MedNote PDF.
 */
export async function shareDocumentPdf(
  request: MedNoteRequest,
  mode: 'draft' | 'official',
  doctorDataOverride?: DoctorIssuanceData
): Promise<'shared' | 'downloaded'> {
  const blob = await buildDocumentPdfBlob(request, mode, doctorDataOverride);
  const fileName = buildDocumentFileName(request, mode);
  return shareOrDownloadBlob(blob, fileName, `${request.serviceName} (${request.id})`);
}

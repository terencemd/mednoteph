/**
 * ============================================================================
 * MedNote PH — Gmail Bank / GCash / Maya / QR Ph Auto-Verification Script
 * ============================================================================
 * Runs every 5 minutes in your clinic Gmail (Google Apps Script).
 * 1. Scans recent incoming credit alert emails (GCash, Maya, BPI, BDO,
 *    UnionBank, GoTyme, SeaBank, Metrobank, Landbank, InstaPay / QR Ph).
 * 2. Extracts the Reference Number and PHP Amount.
 * 3. Writes each confirmed credit to Firestore: /verified_credits/{normalizedRef}
 * 4. Automatically matches Pending Review requests in /requests and updates
 *    their paymentVerification.status = "bank_verified" when amount >= fee!
 *
 * SETUP (takes ~3 minutes, ₱0 cost):
 * 1. Open https://script.google.com while signed in as burgoterence@gmail.com
 * 2. Create a new project ("MedNote Payment Matcher") and paste this file.
 * 3. In Project Settings -> check "Show appsscript.json manifest file in editor",
 *    and add these oauthScopes to appsscript.json:
 *      "oauthScopes": [
 *        "https://www.googleapis.com/auth/gmail.modify",
 *        "https://www.googleapis.com/auth/datastore",
 *        "https://www.googleapis.com/auth/script.external_request"
 *      ]
 * 4. Run `syncBankEmailsToMedNote()` once to authorize Gmail + Firestore.
 * 5. In Triggers (clock icon on left), add a Time-driven trigger:
 *    Function: syncBankEmailsToMedNote | Every 5 minutes.
 */

const FIREBASE_PROJECT_ID = 'imperial-clarity-v77bw';
const FIRESTORE_DATABASE_ID = 'ai-studio-mednote-0f8924f1-5bcb-4ff6-b793-70424dc6c300';
const PROCESSED_LABEL_NAME = 'MedNote/Processed';

// Gmail search query for incoming Philippine bank / e-wallet credit alerts (last 7 days)
const GMAIL_SEARCH_QUERY =
  'newer_than:7d -label:"MedNote/Processed" (' +
  'from:gcash OR from:maya OR from:paymaya OR from:bpi OR from:bdo OR ' +
  'from:unionbankph OR from:gotyme OR from:seabank OR from:metrobank OR from:landbank OR ' +
  '"InstaPay" OR "QR Ph" OR "You have received" OR "received PHP" OR "credited to your"' +
  ')';

function syncBankEmailsToMedNote() {
  const label = getOrCreateLabel_(PROCESSED_LABEL_NAME);
  const threads = GmailApp.search(GMAIL_SEARCH_QUERY, 0, 30);
  if (!threads.length) {
    Logger.log('No new payment alert emails found.');
    return;
  }

  let matchedCredits = 0;

  for (const thread of threads) {
    const messages = thread.getMessages();
    let threadHadCredit = false;

    for (const msg of messages) {
      const subject = msg.getSubject() || '';
      const body = msg.getPlainBody() || '';
      const from = msg.getFrom() || '';
      const receivedAt = msg.getDate().toISOString();

      const parsed = parsePhilippineCreditEmail_(subject, body, from);
      if (!parsed) continue;

      threadHadCredit = true;
      matchedCredits++;

      // 1. Write confirmed credit to /verified_credits/{normalizedRef}
      upsertVerifiedCredit_({
        normalizedRef: parsed.normalizedRef,
        rawRef: parsed.rawRef,
        amount: parsed.amount,
        source: parsed.source,
        receivedAt: receivedAt,
        emailSubject: subject.slice(0, 140),
      });

      // 2. Auto-match any pending MedNote request with this reference number
      autoMatchPendingRequest_(parsed, receivedAt);
    }

    if (threadHadCredit) {
      thread.addLabel(label);
    }
  }

  Logger.log('Processed ' + matchedCredits + ' confirmed bank/e-wallet credit(s).');
}

function normalizeRef_(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_.#]/g, '');
}

/**
 * Parses common Philippine bank & e-wallet incoming credit emails.
 * Returns { rawRef, normalizedRef, amount, source } or null if not a credit email.
 */
function parsePhilippineCreditEmail_(subject, body, from) {
  const text = subject + '\n' + body;

  // Ignore outgoing/debit/OTP emails
  if (/(sent|transferred to|paid to|one-time pin|otp|verification code|debited)/i.test(subject)) {
    return null;
  }

  // Must look like an incoming credit / receipt
  if (!/(received|credited|deposited|incoming|instapay|qr\s?ph|gcash|maya)/i.test(text)) {
    return null;
  }

  // Extract PHP amount (e.g., PHP 350.00, Php350, ₱350.00, P 350.00)
  const amountMatch = text.match(/(?:PHP|Php|₱|P)\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/);
  if (!amountMatch) return null;
  const amount = parseFloat(amountMatch[1].replace(/,/g, ''));
  if (!amount || isNaN(amount) || amount < 50) return null;

  // Extract Reference Number (GCash 13-digit, Maya 12-char, InstaPay/QR Ph ref)
  let rawRef = '';
  const refPatterns = [
    /(?:Ref(?:erence)?\s*(?:No\.?|Number|ID|#)?|Trace\s*No\.?|Transaction\s*(?:No\.?|ID))\s*[:#\-]?\s*([A-Za-z0-9\-]{8,36})/i,
    /\b([0-9]{13})\b/, // GCash 13-digit fallback
  ];

  for (const pattern of refPatterns) {
    const m = text.match(pattern);
    if (m && m[1]) {
      rawRef = m[1].trim();
      break;
    }
  }

  const normalizedRef = normalizeRef_(rawRef);
  if (normalizedRef.length < 8 || normalizedRef.length > 64) {
    return null;
  }

  const source = detectSourceName_(from + ' ' + subject);
  return { rawRef, normalizedRef, amount, source };
}

function detectSourceName_(str) {
  const s = str.toLowerCase();
  if (s.includes('gcash')) return 'GCash Email';
  if (s.includes('maya') || s.includes('paymaya')) return 'Maya Email';
  if (s.includes('bpi')) return 'BPI Email';
  if (s.includes('bdo')) return 'BDO Email';
  if (s.includes('unionbank')) return 'UnionBank Email';
  if (s.includes('gotyme')) return 'GoTyme Email';
  if (s.includes('seabank')) return 'SeaBank Email';
  if (s.includes('metrobank')) return 'Metrobank Email';
  if (s.includes('landbank')) return 'Landbank Email';
  return 'Bank / QR Ph Email';
}

function firestoreBaseUrl_() {
  return (
    'https://firestore.googleapis.com/v1/projects/' +
    FIREBASE_PROJECT_ID +
    '/databases/' +
    FIRESTORE_DATABASE_ID +
    '/documents'
  );
}

function firestoreFetch_(url, method, payload) {
  const options = {
    method: method,
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    },
    muteHttpExceptions: true,
  };
  if (payload) {
    options.payload = JSON.stringify(payload);
  }
  const res = UrlFetchApp.fetch(url, options);
  const code = res.getResponseCode();
  if (code >= 400) {
    Logger.log('Firestore HTTP ' + code + ' on ' + url + ': ' + res.getContentText());
    return null;
  }
  return JSON.parse(res.getContentText() || '{}');
}

function upsertVerifiedCredit_(credit) {
  const url =
    firestoreBaseUrl_() +
    '/verified_credits/' +
    encodeURIComponent(credit.normalizedRef);

  const body = {
    fields: {
      normalizedRef: { stringValue: credit.normalizedRef },
      rawRef: { stringValue: credit.rawRef },
      amount: { doubleValue: credit.amount },
      source: { stringValue: credit.source },
      receivedAt: { stringValue: credit.receivedAt },
      emailSubject: { stringValue: credit.emailSubject || '' },
      updatedAt: { timestampValue: new Date().toISOString() },
    },
  };

  firestoreFetch_(url, 'patch', body);
}

function autoMatchPendingRequest_(parsed, receivedAt) {
  const queryUrl = firestoreBaseUrl_() + ':runQuery';
  const queryBody = {
    structuredQuery: {
      from: [{ collectionId: 'requests' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: 'status' },
                op: 'EQUAL',
                value: { stringValue: 'Pending Review' },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: 'paymentReferenceNumber' },
                op: 'EQUAL',
                value: { stringValue: parsed.normalizedRef },
              },
            },
          ],
        },
      },
      limit: 5,
    },
  };

  const results = firestoreFetch_(queryUrl, 'post', queryBody);
  if (!Array.isArray(results)) return;

  for (const row of results) {
    if (!row.document || !row.document.name || !row.document.fields) continue;
    const fields = row.document.fields;
    const fee = Number(
      (fields.fee && (fields.fee.integerValue || fields.fee.doubleValue)) || 0
    );

    const isSufficient = parsed.amount >= fee;
    const verificationStatus = isSufficient ? 'bank_verified' : 'ai_flagged';
    const summary = isSufficient
      ? 'Auto-matched incoming ' +
        parsed.source +
        ' credit of ₱' +
        parsed.amount +
        ' (Ref ' +
        parsed.rawRef +
        ').'
      : 'Bank email matched Ref ' +
        parsed.rawRef +
        ', but amount ₱' +
        parsed.amount +
        ' is below required ₱' +
        fee +
        '.';

    const patchUrl =
      'https://firestore.googleapis.com/v1/' +
      row.document.name +
      '?updateMask.fieldPaths=paymentVerification&updateMask.fieldPaths=updatedAt';

    const patchBody = {
      fields: {
        paymentVerification: {
          mapValue: {
            fields: {
              status: { stringValue: verificationStatus },
              summary: { stringValue: summary },
              extractedAmount: { doubleValue: parsed.amount },
              extractedReference: { stringValue: parsed.rawRef },
              extractedDateTime: { stringValue: receivedAt },
              checkedAt: { stringValue: new Date().toISOString() },
              verifiedBy: { stringValue: 'gmail_auto_matcher' },
            },
          },
        },
        updatedAt: { timestampValue: new Date().toISOString() },
      },
    };

    firestoreFetch_(patchUrl, 'patch', patchBody);
  }
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

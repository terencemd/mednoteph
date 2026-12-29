# Automated Payment Verification Setup (MedNote PH)

MedNote PH combines **4 layers** of payment protection with **₱0 gateway fees**:

1. **Strict Per-App Reference Validation** — Blocks invented/junk references (`123`, `asdf`, `0000000000000`) before submission (GCash = 13 digits, Maya = 12 alphanumeric, QR Ph/Bank = 8–32 alphanumeric).
2. **Atomic Duplicate Reference Lock (`used_payment_refs`)** — Prevents reusing one payment reference across multiple requests.
3. **Gemini AI Receipt Auto-Check (`netlify/functions/verify-receipt.mjs`)** — Automatically reads the patient's uploaded receipt screenshot to verify amount, reference #, and recipient name.
4. **Gmail Bank / E-Wallet Credit Auto-Matcher (`scripts/gmail-payment-matcher.gs`)** — Watches your incoming bank/GCash/Maya credit alert emails every 5 minutes, logs confirmed credits in Firestore (`verified_credits`), and automatically marks matching requests **`Bank Email Verified`**.

---

## Step 1: Enable Gemini AI Receipt Auto-Check (Netlify)

1. Open your MedNote site in **Netlify Dashboard** → **Site configuration** → **Environment variables**.
2. Add:
   - `GEMINI_API_KEY`: Your Google AI Studio Gemini API key.
   - `CLINIC_RECIPIENT_KEYWORDS` *(optional)*: Comma-separated words from your receiving account name (e.g., `BURGO,TERENCE,MEDNOTE`). If a receipt shows a different recipient, Gemini flags it.
3. Redeploy the site on Netlify.

*(If `GEMINI_API_KEY` is not set yet, patient submissions still work normally — receipt screenshots are saved privately for manual physician review.)*

---

## Step 2: Enable Gmail Bank / GCash Email Auto-Matcher (3 minutes, ₱0)

1. Open [script.google.com](https://script.google.com) signed in as `burgoterence@gmail.com`.
2. Click **New project** and name it **MedNote Payment Matcher**.
3. Copy the entire contents of `scripts/gmail-payment-matcher.gs` into `Code.gs`.
4. Click **Project Settings** (gear icon) → check **Show "appsscript.json" manifest file in editor**.
5. Open `appsscript.json` and add `oauthScopes`:
   ```json
   {
     "timeZone": "Asia/Manila",
     "exceptionLogging": "STACKDRIVER",
     "runtimeVersion": "V8",
     "oauthScopes": [
       "https://www.googleapis.com/auth/gmail.modify",
       "https://www.googleapis.com/auth/datastore",
       "https://www.googleapis.com/auth/script.external_request"
     ]
   }
   ```
6. Click **Run** on `syncBankEmailsToMedNote` once and approve the Gmail + Firestore permissions.
7. Click **Triggers** (clock icon) → **Add Trigger**:
   - Function: `syncBankEmailsToMedNote`
   - Event source: **Time-driven**
   - Type: **Minutes timer** → **Every 5 minutes**

---

## Step 3: Deploy Updated Firestore Security Rules

Deploy the updated `firestore.rules` to your Firebase project (`imperial-clarity-v77bw`, database `ai-studio-mednote-0f8924f1-5bcb-4ff6-b793-70424dc6c300`) so `used_payment_refs`, `payment_receipts`, and `verified_credits` are active.

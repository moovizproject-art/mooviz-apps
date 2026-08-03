# OTP Resilience & Admin Tooling — Design Spec

**Date:** 2026-08-04
**Status:** Approved

## Overview

Rising user complaints about SMS OTP not arriving during registration/login. Since `dfd8373e` (2026-06-01) removed the email-verification gate, phone OTP is the *only* verification gate in the app — a user who can't receive SMS is completely locked out, with no fallback and no admin recourse. This adds a self-serve "continue without verification" escape hatch plus admin tooling to unblock and manually create accounts, while keeping phone verification meaningful as an anti-abuse signal (not just dropping it).

## Goals

1. User stuck on OTP (no SMS after 1 resend + ~60s) can continue into the app without completing verification
2. Unverified users can browse but cannot post (sender) or accept (driver) deliveries until cleared
3. Admin can manually clear a stuck/skipped user via the admin panel
4. Admin can manually create a full account on behalf of a user who can't get the app working at all
5. All status transitions are server-validated — no client-trusted verification flags
6. Diagnose current SMS delivery failures via Cloud Logging (separate investigative task, not part of this build)

## Non-Goals

- No new support-staff role — reuses existing admin accounts (`role === 'admin'` on the Firestore user doc)
- No change to KYC — phone verification and KYC review remain independent gates
- Not replacing/rebuilding the existing OTP resend mechanism (`OTPScreen.tsx`) — it already works correctly (fresh `verifyPhoneNumber` call per resend, 120s cooldown, 5-attempt cap); the 5-attempt cap becomes largely moot once skip is available after 1 resend
- No retroactive enforcement against users who registered before this ships (grandfathered as verified)

## Data Model Changes

### User Document — New Field (`shared/src/types/user.ts`)

```typescript
phoneVerification?: {
  status: 'verified' | 'skipped' | 'admin_created' | 'admin_cleared';
  verifiedAt?: Timestamp;   // set when status becomes 'verified' via real OTP
  skippedAt?: Timestamp;    // set when user taps "continue without verification"
  clearedBy?: string;       // admin uid, only for 'admin_cleared'
  clearedAt?: Timestamp;
}
```

**Missing field = verified.** Every user doc created before this feature ships has no `phoneVerification` field. Server-side enforcement treats absence as verified — only an explicit `status: 'skipped'` blocks posting/accepting. This means no pre-existing account (including Glide-migrated drivers) is retroactively restricted.

**`skipped` → `verified` is a one-way upgrade.** If a delayed SMS lets a skipped user complete real verification later, `confirmPhoneVerified` overwrites the status. Real verification always wins; nothing downgrades a `verified` status back to `skipped`.

## Server-Side Validation (closing the trust loop)

Today, `lastOtpAt` is written entirely client-side after Firebase Phone Auth succeeds — nothing stops a modified client from asserting verification without it. This design does not repeat that mistake for the new field:

- **`confirmPhoneVerified`** (new callable, self-only): called right after phone-linking succeeds. Validates `request.auth.token.phone_number` (a claim Firebase itself sets on the ID token only after real SMS verification — unforgeable by the client) matches the phone on the user's doc, then writes `status: 'verified', verifiedAt: serverTimestamp()`. This becomes the authoritative backend record; the mobile-only `lastOtpAt` field is unchanged and continues to drive the existing 180-day local re-verify UX gate.
- **`skipPhoneVerification`** (new callable, self-only): no target-uid parameter — operates only on `request.auth.uid`. Writes `status: 'skipped', skippedAt: serverTimestamp()`.
- **`adminClearPhoneVerification({ targetUid })`** (new callable, admin-gated): writes `status: 'admin_cleared', clearedBy, clearedAt`.
- **`adminCreateUser({ fullName, phone, city, role })`** (new callable, admin-gated): extends the existing `createUser` logic; checks phone availability via the existing `checkPhoneAvailable`; creates the Firebase Auth user (phone-only, no password) and Firestore doc with `status: 'admin_created'`.
- **Firestore rules**: deny any direct client write to `phoneVerification` on the user doc — all writes to that field happen exclusively through the callables above (Admin SDK, bypasses rules).

### Admin auth pattern

Two existing, inconsistent admin-check patterns exist in the codebase: `adminCallable.ts` uses an email allowlist + a Firestore `adminActions/config.adminUids` fallback; `kycCallable.ts` uses `users/{uid}.role === 'admin'`. The admin web app itself (`apps/admin/src/services/auth.ts`) authenticates against the `role` field, so the two new admin callables use that pattern via a new shared `requireAdmin()` helper (extracted since two new callables now need it, rather than a third inline duplicate). The pre-existing `adminCallable.ts` allowlist is left untouched — out of scope for this change.

## Enforcement

Added at the top of two existing callables in `functions/src/callable/deliveryCallable.ts`, inside their existing transactions, reading the actor's own user doc:

- `createDelivery` (sender posting) — reject if `phoneVerification?.status === 'skipped'`
- `selectDriver` / driver-accept path — same check on the driver's doc

Rejection uses a stable machine-readable error (`HttpsError` with `details: { reason: 'phone_unverified' }`), not string-matched message text, so the client can render a proper localized error regardless of function message language.

Drivers remain independently gated by the existing KYC/`driverUnlocked` flow — `phoneVerification` is an additional, orthogonal gate, not a replacement.

## Mobile UI

**`OTPScreen.tsx`**: after 1 resend + ~60s with no code received, a "Continue without verification" link appears below the existing resend link, same visual weight (not more prominent — shouldn't outcompete waiting for a legitimate SMS). Tapping opens a confirmation modal explaining the trade-off, then calls `skipPhoneVerification` and proceeds into the app.

**Settings**: a "Verify phone" option lets a skipped user retry the real OTP flow anytime, calling `confirmPhoneVerified` on success.

**Post/accept rejection**: if the backend rejects due to `phone_unverified`, the client shows a modal explaining why with a "Verify now" CTA back to the OTP flow.

## Admin Panel UI (`apps/admin/src`)

- `UserDetailPage.tsx` gets a "Phone Verification" panel alongside the existing KYC panel: status badge (Verified/Skipped/Admin Created/Admin Cleared), timestamps, and a "Clear manually" button (calls `adminClearPhoneVerification`) when status is `skipped`.
- Users list gets a filter/badge for `skipped` accounts so admins can triage proactively instead of opening profiles one at a time.
- New "Create user" action (form: name/phone/city/role) calling `adminCreateUser`.

## Testing

Extends the existing 122-test suite (`functions/src/__tests__/`):

- Unit tests per new callable: auth/validation branches, self-only enforcement, admin-gating
- E2e sequences: skip → blocked from posting/accepting → admin clears → unblocked; forged/mismatched `phone_number` claim → `confirmPhoneVerified` rejected; missing `phoneVerification` field → treated as verified, unaffected
- Firestore rules test: direct client write attempting `phoneVerification.status = 'verified'` → denied
- Manual QA on a real device for the skip-flow UI end to end before considering this done

## Key Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Skip trigger | Self-serve, after 1 resend + ~60s no code | Fast relief for the complaint volume without making skip the first thing users see |
| Skip restrictions | Blocks posting (sender) and accepting (driver) until cleared, for both roles | Phone verification is the only anti-abuse signal senders have today (no sender KYC); dropping it entirely would open spam/fake-account risk |
| Admin scope | Both: unblock existing stuck accounts AND create new accounts on behalf of users who can't get the app working at all | Covers both the reactive backlog and the "can't even register" case |
| Admin access tier | Existing 3 admin accounts, `role === 'admin'` check | Matches how the admin app already authenticates; no new role needed yet |
| Verification authority | Server-validated via Firebase's `phone_number` ID token claim | Client-only flags are trivially spoofable and violate the project's existing server-side-validation rule for status transitions |
| Force-resend | Not rebuilt — existing mechanism in `OTPScreen.tsx` already works | Root cause of complaints is delivery failure, not a broken resend button; skip covers the actual gap |

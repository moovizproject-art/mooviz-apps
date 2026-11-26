import * as admin from "firebase-admin";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "../utils/logger";

const db = admin.firestore();

/** How long a new user gets to complete SMS verification before being let in anyway. */
export const AUTO_SKIP_AFTER_MINUTES = 10;
/** Only look at recent signups — older unverified accounts are left to admins. */
const LOOKBACK_DAYS = 7;

/**
 * A user is let in automatically when they still have no phone linked in Firebase
 * Auth, have no phone-verification state of any kind, and the account is active.
 * Policy (2026-11-25): skipped users get full sender access; drivers stay gated by KYC.
 */
export function isAutoSkipEligible(
  userData: FirebaseFirestore.DocumentData,
  authUser: { phoneNumber?: string } | undefined,
): boolean {
  if (!authUser || authUser.phoneNumber) return false;
  if (userData.phoneVerification?.status) return false;
  if (userData.lastOtpAt) return false;
  const status = userData.status ?? "active";
  return status === "active";
}

/**
 * Israeli carriers silently drop some Firebase SMS, leaving new users stuck at OTP
 * until an admin clears them by hand. Every 5 minutes, mark recent signups that are
 * still unverified after AUTO_SKIP_AFTER_MINUTES as `skipped`, which the app already
 * treats as a bypass (RootNavigator bypassStatuses).
 */
export const autoSkipPhoneVerification = onSchedule(
  { schedule: "every 5 minutes", timeZone: "Asia/Jerusalem", retryCount: 1 },
  async () => {
    const now = Date.now();
    const snap = await db
      .collection("users")
      .where("createdAt", ">=", admin.firestore.Timestamp.fromMillis(now - LOOKBACK_DAYS * 864e5))
      .where("createdAt", "<=", admin.firestore.Timestamp.fromMillis(now - AUTO_SKIP_AFTER_MINUTES * 6e4))
      .get();

    const candidates = snap.docs.filter((d) => {
      const x = d.data();
      return !x.phoneVerification?.status && !x.lastOtpAt;
    });
    if (candidates.length === 0) return;

    let skipped = 0;
    for (let i = 0; i < candidates.length; i += 100) {
      const chunk = candidates.slice(i, i + 100);
      const { users } = await admin.auth().getUsers(chunk.map((d) => ({ uid: d.id })));
      const authByUid = new Map(users.map((u) => [u.uid, u]));
      const batch = db.batch();
      let writes = 0;
      for (const d of chunk) {
        if (!isAutoSkipEligible(d.data(), authByUid.get(d.id))) continue;
        const ts = admin.firestore.Timestamp.now();
        batch.update(d.ref, {
          phoneVerification: { status: "skipped", skippedAt: ts, autoSkipped: true },
          updatedAt: ts,
        });
        writes++;
      }
      if (writes > 0) await batch.commit();
      skipped += writes;
    }

    // uids only — no PII in logs (GDPR logging rule)
    logger.info("autoSkipPhoneVerification: done", { candidates: candidates.length, skipped });
  },
);

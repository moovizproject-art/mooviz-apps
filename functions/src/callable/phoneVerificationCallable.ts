import * as admin from "firebase-admin";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logger } from "../utils/logger";

const db = admin.firestore();

/**
 * Confirm phone verification server-side using the Firebase Auth ID token's
 * phone_number claim — set only after real SMS verification, unforgeable by
 * the client. Called by the mobile app right after phone linking succeeds.
 */
export const confirmPhoneVerified = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Authentication required");
  }

  const tokenPhone = request.auth?.token?.phone_number as string | undefined;
  if (!tokenPhone) {
    throw new HttpsError("failed-precondition", "No verified phone number on auth token");
  }

  const userRef = db.collection("users").doc(uid);
  const userDoc = await userRef.get();
  if (!userDoc.exists) {
    throw new HttpsError("not-found", "User profile not found");
  }

  const userPhone = userDoc.data()?.phone;
  if (userPhone !== tokenPhone) {
    logger.warn("confirmPhoneVerified: token phone does not match profile phone", { uid });
    throw new HttpsError("failed-precondition", "Verified phone does not match profile phone");
  }

  await userRef.update({
    phoneVerification: {
      status: "verified",
      verifiedAt: admin.firestore.Timestamp.now(),
    },
    updatedAt: admin.firestore.Timestamp.now(),
  });

  return { success: true };
});

/**
 * Self-only: mark the caller's own phone verification as skipped.
 * Used when a user can't receive the SMS OTP after at least one resend.
 *
 * Constraint: never downgrades a user who is already satisfied. No-ops when the
 * status is verified / admin_cleared / admin_created (so a skip can't silently
 * undo an admin's action), and when the doc has a lastOtpAt (grandfathered users
 * who completed a real OTP before phoneVerification existed — skipping would
 * strip access they already had).
 */
export const skipPhoneVerification = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Authentication required");
  }

  const userRef = db.collection("users").doc(uid);
  const userDoc = await userRef.get();
  if (!userDoc.exists) {
    throw new HttpsError("not-found", "User profile not found");
  }

  // Do not downgrade a user who already satisfies phone verification.
  // - verified: irreversible
  // - admin_cleared / admin_created: a self-serve skip must not undo an admin action
  // - lastOtpAt present: grandfathered user who completed a real OTP (written
  //   client-side by OTPScreen; not part of the typed User interface)
  const userData = userDoc.data();
  const currentStatus = userData?.phoneVerification?.status;
  const nonDowngradableStatuses = ["verified", "admin_cleared", "admin_created"];
  if (nonDowngradableStatuses.includes(currentStatus) || userData?.lastOtpAt) {
    logger.info("skipPhoneVerification: user already verified/cleared, no-op", { uid });
    return { success: true };
  }

  await userRef.update({
    phoneVerification: {
      status: "skipped",
      skippedAt: admin.firestore.Timestamp.now(),
    },
    updatedAt: admin.firestore.Timestamp.now(),
  });

  logger.info("skipPhoneVerification: user skipped OTP verification", { uid });

  return { success: true };
});

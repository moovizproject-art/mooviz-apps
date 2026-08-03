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
 * Constraint: never downgrades a "verified" status. If already verified,
 * returns success as a no-op (verification is irreversible).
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

  // Do not downgrade verified status; it is irreversible
  const currentStatus = userDoc.data()?.phoneVerification?.status;
  if (currentStatus === "verified") {
    logger.info("skipPhoneVerification: user already verified, skipping no-op", { uid });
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

jest.mock("firebase-admin", () => ({
  firestore: Object.assign(jest.fn(() => ({})), { Timestamp: { now: jest.fn(), fromMillis: jest.fn() } }),
  auth: jest.fn(),
  initializeApp: jest.fn(),
}));

import { isAutoSkipEligible } from "../scheduled/autoSkipPhoneVerification";

const authNoPhone = { phoneNumber: undefined };

describe("isAutoSkipEligible", () => {
  test("eligible: active user, no phone linked, no verification state", () => {
    expect(isAutoSkipEligible({ status: "active" }, authNoPhone)).toBe(true);
  });

  test("eligible when account status is missing (treated as active)", () => {
    expect(isAutoSkipEligible({}, authNoPhone)).toBe(true);
  });

  test("not eligible when a phone is already linked in Firebase Auth", () => {
    expect(isAutoSkipEligible({}, { phoneNumber: "+972501234567" })).toBe(false);
  });

  test("not eligible when the Auth user is missing", () => {
    expect(isAutoSkipEligible({}, undefined)).toBe(false);
  });

  test.each(["verified", "skipped", "admin_cleared", "admin_created"])(
    "not eligible when phoneVerification is already %s",
    (status) => {
      expect(isAutoSkipEligible({ phoneVerification: { status } }, authNoPhone)).toBe(false);
    },
  );

  test("not eligible for a grandfathered user with lastOtpAt", () => {
    expect(isAutoSkipEligible({ lastOtpAt: new Date() }, authNoPhone)).toBe(false);
  });

  test.each(["suspended", "blocked"])("not eligible when account is %s", (status) => {
    expect(isAutoSkipEligible({ status }, authNoPhone)).toBe(false);
  });
});

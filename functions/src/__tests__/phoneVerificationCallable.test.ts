/**
 * Tests for functions/src/callable/phoneVerificationCallable.ts
 */
import { HttpsError } from "firebase-functions/v2/https";

// ---------------------------------------------------------------------------
// Mock firebase-admin BEFORE importing the callable module
// ---------------------------------------------------------------------------
const mockTimestamp = {
  toMillis: () => Date.now(),
  toDate: () => new Date(),
};
const mockTimestampNow = jest.fn(() => mockTimestamp);

const mockDocGet = jest.fn();
const mockDocUpdate = jest.fn();

const mockDocRef = {
  get: mockDocGet,
  update: mockDocUpdate,
};

const mockCollectionRef = {
  doc: jest.fn(() => mockDocRef),
};

const mockDb = {
  collection: jest.fn(() => mockCollectionRef),
};

jest.mock("firebase-admin", () => ({
  firestore: Object.assign(jest.fn(() => mockDb), {
    Timestamp: { now: mockTimestampNow },
  }),
  initializeApp: jest.fn(),
}));

jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// ---------------------------------------------------------------------------
// Import the module under test (must come AFTER mocks)
// ---------------------------------------------------------------------------
import { confirmPhoneVerified, skipPhoneVerification } from "../callable/phoneVerificationCallable";

interface CallableRequest {
  auth?: { uid: string; token?: Record<string, unknown> };
  data: Record<string, unknown>;
}

async function callFunction(fn: any, request: CallableRequest) {
  return fn.run(request);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("confirmPhoneVerified", () => {
  test("throws unauthenticated when no auth", async () => {
    await expect(
      callFunction(confirmPhoneVerified, { data: {} })
    ).rejects.toThrow(HttpsError);
  });

  test("throws failed-precondition when token has no phone_number claim", async () => {
    await expect(
      callFunction(confirmPhoneVerified, { auth: { uid: "user-1", token: {} }, data: {} })
    ).rejects.toThrow(HttpsError);
  });

  test("throws not-found when user doc missing", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: false });
    await expect(
      callFunction(confirmPhoneVerified, {
        auth: { uid: "user-1", token: { phone_number: "+972501234567" } },
        data: {},
      })
    ).rejects.toThrow(HttpsError);
  });

  test("throws failed-precondition when token phone does not match profile phone", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({ phone: "+972500000000" }) });
    await expect(
      callFunction(confirmPhoneVerified, {
        auth: { uid: "user-1", token: { phone_number: "+972501234567" } },
        data: {},
      })
    ).rejects.toThrow(HttpsError);
    expect(mockDocUpdate).not.toHaveBeenCalled();
  });

  test("matches a local-format profile phone (05…) against the E.164 token phone", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({ phone: "050-123-4567" }) });
    const result = await callFunction(confirmPhoneVerified, {
      auth: { uid: "user-1", token: { phone_number: "+972501234567" } },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneVerification: expect.objectContaining({ status: "verified" }),
      })
    );
  });

  test("writes verified status when token phone matches profile phone", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({ phone: "+972501234567" }) });
    const result = await callFunction(confirmPhoneVerified, {
      auth: { uid: "user-1", token: { phone_number: "+972501234567" } },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneVerification: expect.objectContaining({ status: "verified" }),
      })
    );
  });
});

describe("skipPhoneVerification", () => {
  test("throws unauthenticated when no auth", async () => {
    await expect(
      callFunction(skipPhoneVerification, { data: {} })
    ).rejects.toThrow(HttpsError);
  });

  test("throws not-found when user doc missing", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: false });
    await expect(
      callFunction(skipPhoneVerification, { auth: { uid: "user-1" }, data: {} })
    ).rejects.toThrow(HttpsError);
  });

  test("writes skipped status for the caller's own uid only", async () => {
    mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({}) });
    const result = await callFunction(skipPhoneVerification, {
      auth: { uid: "user-1" },
      data: { targetUid: "someone-else" }, // must be ignored — no target param exists
    });
    expect(result).toEqual({ success: true });
    expect(mockCollectionRef.doc).toHaveBeenCalledWith("user-1");
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneVerification: expect.objectContaining({ status: "skipped" }),
      })
    );
  });

  test("does not downgrade verified status; returns success as no-op", async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ phoneVerification: { status: "verified" } }),
    });
    const result = await callFunction(skipPhoneVerification, {
      auth: { uid: "user-1" },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).not.toHaveBeenCalled();
  });

  test("does not downgrade admin_cleared status; returns success as no-op", async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ phoneVerification: { status: "admin_cleared" } }),
    });
    const result = await callFunction(skipPhoneVerification, {
      auth: { uid: "user-1" },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).not.toHaveBeenCalled();
  });

  test("does not downgrade admin_created status; returns success as no-op", async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ phoneVerification: { status: "admin_created" } }),
    });
    const result = await callFunction(skipPhoneVerification, {
      auth: { uid: "user-1" },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).not.toHaveBeenCalled();
  });

  test("no-ops for a grandfathered user with lastOtpAt and no phoneVerification field", async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ lastOtpAt: mockTimestamp }),
    });
    const result = await callFunction(skipPhoneVerification, {
      auth: { uid: "user-1" },
      data: {},
    });
    expect(result).toEqual({ success: true });
    expect(mockDocUpdate).not.toHaveBeenCalled();
  });
});

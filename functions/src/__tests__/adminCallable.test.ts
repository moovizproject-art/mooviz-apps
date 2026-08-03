/**
 * Tests for functions/src/callable/adminCallable.ts — adminCreateUser only.
 * (getLogs/getSystemVersions/recordDeploy are pre-existing and untested here.)
 */
import { HttpsError } from "firebase-functions/v2/https";

const mockTimestamp = { toMillis: () => Date.now(), toDate: () => new Date() };
const mockTimestampNow = jest.fn(() => mockTimestamp);

const mockConfigDocGet = jest.fn();
const mockPhoneWhereGet = jest.fn();
const mockUserDocSet = jest.fn();

const mockCollectionRef = {
  doc: jest.fn((id?: string) => {
    if (id === "config") return { get: mockConfigDocGet };
    return { set: mockUserDocSet };
  }),
  where: jest.fn(() => ({
    limit: jest.fn(() => ({ get: mockPhoneWhereGet })),
  })),
};

const mockDb = {
  collection: jest.fn(() => mockCollectionRef),
};

const mockCreateUser = jest.fn();

jest.mock("firebase-admin", () => ({
  firestore: Object.assign(jest.fn(() => mockDb), {
    Timestamp: { now: mockTimestampNow },
  }),
  auth: jest.fn(() => ({ createUser: mockCreateUser })),
  initializeApp: jest.fn(),
}));

jest.mock("@google-cloud/logging", () => ({
  Logging: jest.fn(() => ({ getEntries: jest.fn() })),
}));

jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { adminCreateUser } from "../callable/adminCallable";

interface CallableRequest {
  auth?: { uid: string; token?: Record<string, unknown> };
  data: Record<string, unknown>;
}

async function callFunction(fn: any, request: CallableRequest) {
  return fn.run(request);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockConfigDocGet.mockResolvedValue({ exists: false });
});

const ADMIN_AUTH = { uid: "admin-1", token: { email: "admin@mooviz.co.il" } };

describe("adminCreateUser", () => {
  test("throws unauthenticated when no auth", async () => {
    try {
      await callFunction(adminCreateUser, { data: {} });
      fail("expected to throw");
    } catch (err: any) {
      expect(err.code).toBe("unauthenticated");
    }
  });

  test("throws permission-denied for a non-admin caller", async () => {
    try {
      await callFunction(adminCreateUser, {
        auth: { uid: "user-1", token: { email: "notadmin@example.com" } },
        data: { fullName: "Test User", phone: "+972501234567", city: "Tel Aviv", role: "sender" },
      });
      fail("expected to throw");
    } catch (err: any) {
      expect(err.code).toBe("permission-denied");
    }
  });

  test("throws invalid-argument for a non-E.164 phone", async () => {
    await expect(
      callFunction(adminCreateUser, {
        auth: ADMIN_AUTH,
        data: { fullName: "Test User", phone: "0501234567", city: "Tel Aviv", role: "sender" },
      })
    ).rejects.toThrow(HttpsError);
  });

  test("throws already-exists when phone is taken", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: false });
    await expect(
      callFunction(adminCreateUser, {
        auth: ADMIN_AUTH,
        data: { fullName: "Test User", phone: "+972501234567", city: "Tel Aviv", role: "sender" },
      })
    ).rejects.toThrow(HttpsError);
  });

  test("creates Auth user and Firestore doc with status admin_created", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: true });
    mockCreateUser.mockResolvedValueOnce({ uid: "new-uid-123" });

    const result = await callFunction(adminCreateUser, {
      auth: ADMIN_AUTH,
      data: { fullName: "Test User", phone: "+972501234567", city: "Tel Aviv", role: "sender" },
    });

    expect(result).toEqual({ success: true, uid: "new-uid-123" });
    expect(mockCreateUser).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumber: "+972501234567" })
    );
    expect(mockUserDocSet).toHaveBeenCalledWith(
      expect.objectContaining({
        uid: "new-uid-123",
        fullName: "Test User",
        phone: "+972501234567",
        phoneVerification: expect.objectContaining({ status: "admin_created" }),
      })
    );
  });
});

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
const mockCollectionAdd = jest.fn();

const mockCollectionRef = {
  doc: jest.fn((id?: string) => {
    if (id === "config") return { get: mockConfigDocGet };
    return { set: mockUserDocSet };
  }),
  where: jest.fn(() => ({
    limit: jest.fn(() => ({ get: mockPhoneWhereGet })),
  })),
  add: mockCollectionAdd,
};

const mockDb = {
  collection: jest.fn(() => mockCollectionRef),
};

const mockCreateUser = jest.fn();
const mockDeleteUser = jest.fn();

jest.mock("firebase-admin", () => ({
  firestore: Object.assign(jest.fn(() => mockDb), {
    Timestamp: { now: mockTimestampNow },
  }),
  auth: jest.fn(() => ({ createUser: mockCreateUser, deleteUser: mockDeleteUser })),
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
  mockCollectionAdd.mockResolvedValue({ id: "action-1" });
  mockUserDocSet.mockResolvedValue(undefined);
  mockDeleteUser.mockResolvedValue(undefined);
});

const ADMIN_AUTH = { uid: "admin-1", token: { email: "admin@mooviz.co.il" } };

const VALID_PAYLOAD = {
  fullName: "Test User",
  email: "test@example.com",
  phone: "+972501234567",
  city: "Tel Aviv",
  role: "sender",
};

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
        data: { ...VALID_PAYLOAD },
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
        data: { ...VALID_PAYLOAD, phone: "0501234567" },
      })
    ).rejects.toThrow(HttpsError);
  });

  test("throws invalid-argument when email is missing", async () => {
    const data: Record<string, unknown> = { ...VALID_PAYLOAD };
    delete data.email;
    try {
      await callFunction(adminCreateUser, { auth: ADMIN_AUTH, data });
      fail("expected to throw");
    } catch (err: any) {
      expect(err.code).toBe("invalid-argument");
    }
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  test("throws invalid-argument for a malformed email", async () => {
    try {
      await callFunction(adminCreateUser, {
        auth: ADMIN_AUTH,
        data: { ...VALID_PAYLOAD, email: "not-an-email" },
      });
      fail("expected to throw");
    } catch (err: any) {
      expect(err.code).toBe("invalid-argument");
    }
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  test("throws already-exists when phone is taken", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: false });
    await expect(
      callFunction(adminCreateUser, {
        auth: ADMIN_AUTH,
        data: { ...VALID_PAYLOAD },
      })
    ).rejects.toThrow(HttpsError);
  });

  test("throws already-exists when Firebase Auth rejects a duplicate email", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: true });
    mockCreateUser.mockRejectedValueOnce({ code: "auth/email-already-exists" });

    try {
      await callFunction(adminCreateUser, { auth: ADMIN_AUTH, data: { ...VALID_PAYLOAD } });
      fail("expected to throw");
    } catch (err: any) {
      expect(err.code).toBe("already-exists");
      expect(err.message).toMatch(/Email already registered/);
    }
  });

  test("creates Auth user and Firestore doc with status admin_created", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: true });
    mockCreateUser.mockResolvedValueOnce({ uid: "new-uid-123" });

    const result: any = await callFunction(adminCreateUser, {
      auth: ADMIN_AUTH,
      data: { ...VALID_PAYLOAD },
    });

    expect(result.success).toBe(true);
    expect(result.uid).toBe("new-uid-123");
    expect(typeof result.tempPassword).toBe("string");
    expect(result.tempPassword.length).toBeGreaterThanOrEqual(10);

    expect(mockCreateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "test@example.com",
        password: result.tempPassword,
        phoneNumber: "+972501234567",
        displayName: "Test User",
      })
    );
    expect(mockUserDocSet).toHaveBeenCalledWith(
      expect.objectContaining({
        uid: "new-uid-123",
        fullName: "Test User",
        email: "test@example.com",
        phone: "+972501234567",
        phoneVerification: expect.objectContaining({ status: "admin_created" }),
      })
    );
  });

  test("writes an adminActions audit entry on success", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: true });
    mockCreateUser.mockResolvedValueOnce({ uid: "new-uid-123" });

    await callFunction(adminCreateUser, { auth: ADMIN_AUTH, data: { ...VALID_PAYLOAD } });

    expect(mockCollectionAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        adminId: "admin-1",
        action: "admin_create_user",
        targetUserId: "new-uid-123",
      })
    );
  });

  test("deletes the orphaned Auth user when the Firestore write fails", async () => {
    mockPhoneWhereGet.mockResolvedValueOnce({ empty: true });
    mockCreateUser.mockResolvedValueOnce({ uid: "new-uid-123" });
    mockUserDocSet.mockRejectedValueOnce(new Error("firestore down"));

    await expect(
      callFunction(adminCreateUser, { auth: ADMIN_AUTH, data: { ...VALID_PAYLOAD } })
    ).rejects.toThrow(/firestore down/);

    expect(mockDeleteUser).toHaveBeenCalledWith("new-uid-123");
    expect(mockCollectionAdd).not.toHaveBeenCalled();
  });
});

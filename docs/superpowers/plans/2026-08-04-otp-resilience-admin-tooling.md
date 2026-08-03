# OTP Resilience & Admin Tooling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user who can't receive SMS OTP continue into the app (self-serve skip), block posting/accepting deliveries until they're cleared, and give admins tools to clear stuck users or create accounts manually — all server-validated, none of it client-trusted.

**Architecture:** A new `phoneVerification` field on the Firestore `User` doc, written only by Cloud Functions callables (never directly by the client). Two new self-service callables (`confirmPhoneVerified`, `skipPhoneVerification`), one new admin callable (`adminCreateUser`), one new admin direct-Firestore-write function (`clearPhoneVerification`, matching the existing KYC-approval pattern), and a single new check inside the existing `assertUserRole` validator that gates every delivery action that already goes through it.

**Tech Stack:** Firebase Cloud Functions v2 (TypeScript, Node 18), Firestore, `@react-native-firebase/{auth,firestore,functions}` (mobile), React + Firestore Web SDK (admin), Jest (backend tests), `@firebase/rules-unit-testing` (rules tests).

## Global Constraints

- Every Firestore field this feature introduces must be written exclusively via a Cloud Functions callable or an existing admin-only Firestore-rules-gated path — never a rule that lets a regular client set it directly. (Spec: "Server-Side Validation")
- Missing `phoneVerification` field on a user doc = treated as verified. Never retroactively restrict pre-existing accounts. (Spec: "Missing field = verified")
- `skipped` → `verified` is one-way. Nothing ever downgrades a `verified` status. (Spec: "Data Model Changes")
- All new Hebrew user-facing strings must match the existing in-app tone (short, direct, no punctuation flourish) — mirror the style already used in `deliveryCallable.ts` and `auth.ts`'s `mapFirebaseAuthError`.
- Do not touch the pre-existing admin-check inconsistency between `adminCallable.ts` (email allowlist) and `kycCallable.ts` (`role === 'admin'` Firestore lookup) — out of scope. New admin code reuses whichever pattern already governs its file.
- `shared/src/**` changes require rebuilding the functions tarball before deploy (`cd shared && npm pack --pack-destination ../functions/ && pnpm install`) — the TypeScript build passes on a stale tarball but the deployed function silently gets `undefined` for new fields at runtime. This plan does not deploy; the rebuild is the last step, explicitly before deploy, not before every task.
- This app is Hebrew-first with RTL support (see project CLAUDE.md) — no new screens introduced by this plan, only existing-screen extensions, so no new RTL surface area to verify beyond what's noted per task.
- Do not deploy to `mooviz-prod` or run any script against it as part of this plan — every task stops at "tests pass locally." Deployment is a separate, explicitly-confirmed step outside this plan.

---

### Task 1: Shared type — `phoneVerification` on the User model

**Files:**
- Modify: `shared/src/types/user.ts`

**Interfaces:**
- Produces: `PhoneVerificationStatus` (`"verified" | "skipped" | "admin_created" | "admin_cleared"`), `PhoneVerification` interface (`{ status: PhoneVerificationStatus; verifiedAt?: Timestamp; skippedAt?: Timestamp; clearedBy?: string; clearedAt?: Timestamp }`), and `User.phoneVerification?: PhoneVerification`. Every later backend task imports these from `@mooviz/shared`.

- [ ] **Step 1: Add the new types and field**

In `shared/src/types/user.ts`, after the existing `export type UserStatus = "active" | "suspended" | "blocked";` (line 6), add:

```typescript
export type PhoneVerificationStatus = "verified" | "skipped" | "admin_created" | "admin_cleared";

export interface PhoneVerification {
  status: PhoneVerificationStatus;
  verifiedAt?: Timestamp;
  skippedAt?: Timestamp;
  clearedBy?: string;
  clearedAt?: Timestamp;
}
```

Then in the `User` interface, add a field right after `kycStatus: KycStatus;` (line 32):

```typescript
  phoneVerification?: PhoneVerification;
```

- [ ] **Step 2: Typecheck the shared package**

Run: `pnpm --filter @mooviz/shared build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 3: Commit**

```bash
git add shared/src/types/user.ts
git commit -m "feat(shared): add phoneVerification field to User type"
```

---

### Task 2: Firestore rules — protect `phoneVerification` from direct client writes

**Files:**
- Modify: `firestore.rules`
- Test: `functions/src/__tests__/firestoreRules.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: a rules guarantee later tasks rely on — `phoneVerification` can never be set by a non-admin client `updateDoc` call, only by Cloud Functions (Admin SDK bypasses rules) or an authenticated admin (existing `isAdmin()` bypass).

- [ ] **Step 1: Write the failing test**

In `functions/src/__tests__/firestoreRules.test.ts`, inside the existing `describe("update access - protected fields blocked", ...)` block (starts line 228), add a new test right after `test("user cannot set kycStatus to rejected", ...)` (ends line 273):

```typescript
    test("user cannot set phoneVerification directly", async () => {
      const db = authedDb("user-1");
      await assertFails(
        updateDoc(doc(db, "users", "user-1"), {
          phoneVerification: { status: "verified" },
        })
      );
    });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @mooviz/functions test:rules` (requires the Firestore emulator: `firebase emulators:start --only firestore` in another terminal first — see the file's own header comment, lines 39-41, for the exact command)
Expected: FAIL — `phoneVerification` isn't yet excluded from `allowedUserUpdateFields()`, so the write currently *succeeds*, making `assertFails` fail.

- [ ] **Step 3: Add `phoneVerification` to the protected-fields list**

In `firestore.rules`, in the `noProtectedFields()` function (lines 24-29), add `'phoneVerification'` to the list:

```
    function noProtectedFields() {
      return !request.resource.data.diff(resource.data).affectedKeys()
        .hasAny(['role', 'status', 'driverUnlocked',
                 'profilePhotoPath', 'profilePhotoUpdatedAt',
                 'ratingAsDriver', 'ratingAsSender', 'completedDeliveries',
                 'phoneVerification']);
    }
```

(Note: `phoneVerification` is already absent from `allowedUserUpdateFields()`'s `hasOnly()` allowlist, so it's technically already blocked — this makes the intent explicit and matches how `driverUnlocked`/`role`/`status` are handled, rather than relying on an implicit omission.)

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @mooviz/functions test:rules`
Expected: PASS, and no other test in the `update access` describe block regresses.

- [ ] **Step 5: Commit**

```bash
git add firestore.rules functions/src/__tests__/firestoreRules.test.ts
git commit -m "fix(rules): block direct client writes to phoneVerification"
```

---

### Task 3: Backend — `confirmPhoneVerified` and `skipPhoneVerification` callables

**Files:**
- Create: `functions/src/callable/phoneVerificationCallable.ts`
- Test: `functions/src/__tests__/phoneVerificationCallable.test.ts`

**Interfaces:**
- Consumes: `admin.firestore()`, `HttpsError`/`onCall` from `firebase-functions/v2/https`, `logger` from `../utils/logger` (matches `adminCallable.ts`'s import).
- Produces: `confirmPhoneVerified` (self-only, no params; validates `request.auth.token.phone_number` against the user's `phone` field, writes `phoneVerification.status = "verified"`) and `skipPhoneVerification` (self-only, no params; writes `phoneVerification.status = "skipped"`). Both return `{ success: true }`. Task 6 exports both from `index.ts`.

- [ ] **Step 1: Write the failing tests**

Create `functions/src/__tests__/phoneVerificationCallable.test.ts`:

```typescript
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
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd functions && npx jest phoneVerificationCallable --forceExit --detectOpenHandles`
Expected: FAIL with "Cannot find module '../callable/phoneVerificationCallable'".

- [ ] **Step 3: Implement the callables**

Create `functions/src/callable/phoneVerificationCallable.ts`:

```typescript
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
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd functions && npx jest phoneVerificationCallable --forceExit --detectOpenHandles`
Expected: PASS, all 8 tests.

- [ ] **Step 5: Commit**

```bash
git add functions/src/callable/phoneVerificationCallable.ts functions/src/__tests__/phoneVerificationCallable.test.ts
git commit -m "feat(functions): add confirmPhoneVerified and skipPhoneVerification callables"
```

---

### Task 4: Backend — enforce phone verification in `assertUserRole`

**Files:**
- Modify: `functions/src/validators/statusValidator.ts:100-101` (insert after the suspended/blocked block, before `const role = ...`)
- Test: `functions/src/__tests__/statusValidator.test.ts`

**Interfaces:**
- Consumes: nothing new — reads `userData.phoneVerification` off the same `userDoc.data()` object `assertUserRole` already fetches.
- Produces: every caller of `assertUserRole` (`createDelivery`, `expressInterest`, `approveDriver`, `confirmPickup`, `confirmDelivery` — confirmed via `grep -n "assertUserRole(" functions/src/callable/*.ts`) now rejects skipped-phone-verification users with `HttpsError("failed-precondition", ..., { reason: "phone_unverified" })`. This single change satisfies spec goal 2 for both senders (blocked at `createDelivery`) and drivers (blocked at `expressInterest`, their first engagement action) without duplicating the check in two call sites.

- [ ] **Step 1: Write the failing tests**

In `functions/src/__tests__/statusValidator.test.ts`, inside `describe("assertUserRole", ...)` (starts line 296), add after the last existing test (`test("defaults activeMode to client when not set", ...)`, ends line 361):

```typescript
  test("throws failed-precondition when phoneVerification is skipped", async () => {
    const db = mockFirestore({
      role: "sender",
      activeMode: "client",
      phoneVerification: { status: "skipped" },
    });
    await expect(assertUserRole(db, "user-1", "sender")).rejects.toThrow(
      HttpsError
    );
    try {
      await assertUserRole(db, "user-1", "sender");
    } catch (err: any) {
      expect(err.code).toBe("failed-precondition");
      expect(err.details).toEqual({ reason: "phone_unverified" });
    }
  });

  test("allows access when phoneVerification is verified", async () => {
    const db = mockFirestore({
      role: "sender",
      activeMode: "client",
      phoneVerification: { status: "verified" },
    });
    const result = await assertUserRole(db, "user-1", "sender");
    expect(result).toBeTruthy();
  });

  test("allows access when phoneVerification is admin_cleared", async () => {
    const db = mockFirestore({
      role: "sender",
      activeMode: "client",
      phoneVerification: { status: "admin_cleared" },
    });
    const result = await assertUserRole(db, "user-1", "sender");
    expect(result).toBeTruthy();
  });

  test("allows access when phoneVerification field is entirely absent (grandfathered)", async () => {
    const db = mockFirestore({ role: "sender", activeMode: "client" });
    const result = await assertUserRole(db, "user-1", "sender");
    expect(result).toBeTruthy();
  });
```

- [ ] **Step 2: Run the tests to verify the first one fails**

Run: `pnpm --filter @mooviz/functions test:unit`
Expected: FAIL on `"throws failed-precondition when phoneVerification is skipped"` — `assertUserRole` doesn't check this field yet, so no error is thrown.

- [ ] **Step 3: Add the check**

In `functions/src/validators/statusValidator.ts`, insert between the closing `}` of the suspended/blocked block (line 100) and `const role = userData.role ?? "sender";` (line 102):

```typescript
  // Block delivery actions for users who skipped phone verification — they
  // can browse but not post/accept until an admin clears them or they
  // complete real OTP verification via confirmPhoneVerified.
  if (userData.phoneVerification?.status === "skipped") {
    throw new HttpsError(
      "failed-precondition",
      "יש לאמת את מספר הטלפון שלך כדי להמשיך. ניתן לאמת מחדש בהגדרות.",
      { reason: "phone_unverified" }
    );
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @mooviz/functions test:unit`
Expected: PASS, including the full existing `assertUserRole` and `assertValidTransition` suites (no regressions).

- [ ] **Step 5: Commit**

```bash
git add functions/src/validators/statusValidator.ts functions/src/__tests__/statusValidator.test.ts
git commit -m "feat(functions): block delivery actions for skipped phone verification"
```

---

### Task 5: Backend — `adminCreateUser` callable

**Files:**
- Modify: `functions/src/callable/adminCallable.ts` (reuses its existing `assertAdmin()` helper at lines 40-51 — no new admin-check code)
- Test: `functions/src/__tests__/adminCallable.test.ts` (new file — none exists yet for this callable file)

**Interfaces:**
- Consumes: `assertAdmin(request)` (existing, same file), `admin.auth()` (Firebase Admin SDK), `admin.firestore()`.
- Produces: `adminCreateUser({ fullName, phone, city, role })` — admin-gated, creates a phone-only Firebase Auth user (no password) plus a Firestore `users/{uid}` doc with `phoneVerification.status = "admin_created"`. Returns `{ success: true, uid }`. Task 6 exports it from `index.ts`.

- [ ] **Step 1: Write the failing tests**

Create `functions/src/__tests__/adminCallable.test.ts`:

```typescript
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
    await expect(
      callFunction(adminCreateUser, { data: {} })
    ).rejects.toThrow(HttpsError);
  });

  test("throws permission-denied for a non-admin caller", async () => {
    await expect(
      callFunction(adminCreateUser, {
        auth: { uid: "user-1", token: { email: "notadmin@example.com" } },
        data: { fullName: "Test User", phone: "+972501234567", city: "Tel Aviv", role: "sender" },
      })
    ).rejects.toThrow(HttpsError);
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd functions && npx jest adminCallable --forceExit --detectOpenHandles`
Expected: FAIL with "adminCreateUser is not exported" / module error.

- [ ] **Step 3: Implement `adminCreateUser`**

In `functions/src/callable/adminCallable.ts`, add after `recordDeploy` (after line 342, before the closing of the file):

```typescript
// ─── adminCreateUser ───────────────────────────────────────────────────────

/**
 * Admin-only: create a full user account on behalf of someone who contacted
 * support directly because they can't get the app working at all (can't
 * register, can't receive OTP). Creates both the Firebase Auth user
 * (phone-only, no password — admin hands the account to the user separately)
 * and the Firestore profile, flagged admin_created.
 */
export const adminCreateUser = onCall(async (request) => {
  await assertAdmin(request);

  const { fullName, phone, city, role } = request.data ?? {};

  if (!fullName || typeof fullName !== "string" || fullName.trim().length < 2) {
    throw new HttpsError("invalid-argument", "fullName must be at least 2 characters");
  }
  if (!phone || typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone)) {
    throw new HttpsError("invalid-argument", "phone must be in E.164 format (e.g., +972501234567)");
  }
  if (role !== "sender" && role !== "driver") {
    throw new HttpsError("invalid-argument", "role must be 'sender' or 'driver'");
  }

  const phoneCheck = await db.collection("users").where("phone", "==", phone).limit(1).get();
  if (!phoneCheck.empty) {
    throw new HttpsError("already-exists", "Phone number already registered");
  }

  const authUser = await admin.auth().createUser({
    phoneNumber: phone,
    displayName: fullName.trim(),
  });

  const now = admin.firestore.Timestamp.now();

  await db.collection("users").doc(authUser.uid).set({
    uid: authUser.uid,
    fullName: fullName.trim(),
    phone,
    city: typeof city === "string" ? city.trim() : "",
    role,
    activeMode: "client",
    driverAvailable: false,
    driverUnlocked: false,
    profilePhotoURL: "",
    kycDocumentURL: "",
    kycStatus: "pending",
    ratingAsDriver: { average: 0, count: 0 },
    ratingAsSender: { average: 0, count: 0 },
    completedDeliveries: 0,
    status: "active",
    fcmTokens: [],
    location: { lat: 0, lng: 0, geohash: "" },
    phoneVerification: {
      status: "admin_created",
    },
    createdAt: now,
    updatedAt: now,
  });

  logger.info("adminCreateUser: account created", { adminUid: request.auth!.uid, newUid: authUser.uid });

  return { success: true, uid: authUser.uid };
});
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd functions && npx jest adminCallable --forceExit --detectOpenHandles`
Expected: PASS, all 5 tests.

- [ ] **Step 5: Commit**

```bash
git add functions/src/callable/adminCallable.ts functions/src/__tests__/adminCallable.test.ts
git commit -m "feat(functions): add adminCreateUser callable for support-created accounts"
```

---

### Task 6: Backend — export new callables

**Files:**
- Modify: `functions/src/index.ts`

**Interfaces:**
- Consumes: `confirmPhoneVerified`, `skipPhoneVerification` (Task 3), `adminCreateUser` (Task 5).
- Produces: deployable Cloud Functions endpoints.

- [ ] **Step 1: Add the exports**

In `functions/src/index.ts`, after the `export { reviewKYC } from "./callable/kycCallable";` line (line 42), add:

```typescript
export {
  confirmPhoneVerified,
  skipPhoneVerification,
} from "./callable/phoneVerificationCallable";
```

Then update the existing `adminCallable` export block (lines 44-48) to include the new function:

```typescript
export {
  getLogs,
  getSystemVersions,
  recordDeploy,
  adminCreateUser,
} from "./callable/adminCallable";
```

- [ ] **Step 2: Build to verify it compiles**

Run: `pnpm --filter @mooviz/functions build`
Expected: exits 0.

- [ ] **Step 3: Run the full functions test suite**

Run: `pnpm --filter @mooviz/functions test`
Expected: PASS — full suite including everything from Tasks 2-5, no regressions in the pre-existing 122 tests.

- [ ] **Step 4: Commit**

```bash
git add functions/src/index.ts
git commit -m "feat(functions): export phone-verification and adminCreateUser callables"
```

---

### Task 7: Mobile — types, `useAuth.ts` parsing, and `RootNavigator.tsx` gate

**Files:**
- Modify: `apps/mobile/src/types/index.ts:74` (add field near `lastOtpAt?: Date;`)
- Modify: `apps/mobile/src/hooks/useAuth.ts:158,388` (parse the field from Firestore)
- Modify: `apps/mobile/src/navigation/RootNavigator.tsx:375`

**Interfaces:**
- Consumes: nothing new.
- Produces: `User.phoneVerification?: { status: string; verifiedAt?: Date; skippedAt?: Date; clearedBy?: string; clearedAt?: Date }` available on `currentUser` throughout the mobile app; `needsPhoneOtp` gate updated so skip/admin-created/admin-cleared users aren't forced back through OTP on next launch.

- [ ] **Step 1: Add the field to the mobile `User` type**

In `apps/mobile/src/types/index.ts`, right after `lastOtpAt?: Date;` (line 74):

```typescript
  phoneVerification?: {
    status: 'verified' | 'skipped' | 'admin_created' | 'admin_cleared';
    verifiedAt?: Date;
    skippedAt?: Date;
    clearedBy?: string;
    clearedAt?: Date;
  };
```

- [ ] **Step 2: Parse it in `useAuth.ts`**

At both parse sites — line 158 and line 388 — add a line right after `lastOtpAt: safeToDate(data?.lastOtpAt),`:

```typescript
              phoneVerification: data?.phoneVerification
                ? {
                    status: data.phoneVerification.status,
                    verifiedAt: safeToDate(data.phoneVerification.verifiedAt),
                    skippedAt: safeToDate(data.phoneVerification.skippedAt),
                    clearedBy: data.phoneVerification.clearedBy,
                    clearedAt: safeToDate(data.phoneVerification.clearedAt),
                  }
                : undefined,
```

(Match the exact indentation of the surrounding block at each of the two sites — they may differ slightly; mirror whatever indentation `lastOtpAt: safeToDate(data?.lastOtpAt),` uses at that specific site.)

- [ ] **Step 3: Update the `needsPhoneOtp` gate**

In `apps/mobile/src/navigation/RootNavigator.tsx`, change line 375 from:

```typescript
    if (!currentUser?.lastOtpAt) return true;
```

to:

```typescript
    const bypassStatuses = ['skipped', 'admin_created', 'admin_cleared'];
    if (!currentUser?.lastOtpAt && !bypassStatuses.includes(currentUser?.phoneVerification?.status ?? '')) {
      return true;
    }
```

This preserves the existing 180-day re-verify path (still driven purely by `lastOtpAt` for `verified` users — lines 376-377 are unchanged) while satisfying the gate for skip/admin-created/admin-cleared users without ever setting `lastOtpAt` for them.

- [ ] **Step 4: Typecheck**

Run: `pnpm --filter mobile typecheck` (check the exact package name in `apps/mobile/package.json` if this fails — script is `"typecheck": "tsc --noEmit"`)
Expected: exits 0.

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/types/index.ts apps/mobile/src/hooks/useAuth.ts apps/mobile/src/navigation/RootNavigator.tsx
git commit -m "feat(mobile): parse phoneVerification and update OTP gate for skip/admin paths"
```

---

### Task 8: Mobile — client wrappers for the new callables

**Files:**
- Modify: `apps/mobile/src/services/auth.ts`

**Interfaces:**
- Consumes: `@react-native-firebase/functions` (new import in this file).
- Produces: `confirmPhoneVerified(): Promise<void>` and `skipPhoneVerification(): Promise<void>` — thin wrappers around the two new callables, matching the `httpsCallable` pattern already used in `apps/mobile/src/hooks/useDelivery.ts:24-29`. Task 9 calls both.

- [ ] **Step 1: Add the import and wrapper functions**

In `apps/mobile/src/services/auth.ts`, add to the imports at the top (near the existing `import auth from ...` style imports — check the file's current import block):

```typescript
import functions from '@react-native-firebase/functions';
```

Then add, right after `verifyAndLinkPhone` (after line 269, before the `// Firestore user document` section comment):

```typescript
/**
 * Confirm phone verification server-side, right after a successful
 * verifyAndLinkPhone. Uses the Firebase Auth ID token's phone_number claim
 * as proof — see functions/src/callable/phoneVerificationCallable.ts.
 */
export async function confirmPhoneVerified(): Promise<void> {
  await functions().httpsCallable('confirmPhoneVerified')();
}

/**
 * Mark the current user's phone verification as skipped. Used when the
 * user can't receive the SMS OTP after at least one resend.
 */
export async function skipPhoneVerification(): Promise<void> {
  await functions().httpsCallable('skipPhoneVerification')();
}
```

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter mobile typecheck`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add apps/mobile/src/services/auth.ts
git commit -m "feat(mobile): add confirmPhoneVerified and skipPhoneVerification client wrappers"
```

---

### Task 9: Mobile — wire `confirmPhoneVerified` into successful OTP verify, add skip UI to `OTPScreen.tsx`

**Files:**
- Modify: `apps/mobile/src/screens/auth/OTPScreen.tsx`

**Interfaces:**
- Consumes: `confirmPhoneVerified`, `skipPhoneVerification` from `../../services/auth` (Task 8).
- Produces: the actual user-facing skip flow described in the spec.

- [ ] **Step 1: Import the new functions**

In `apps/mobile/src/screens/auth/OTPScreen.tsx`, update the existing import (line 26):

```typescript
import { sendPhoneOTP, verifyAndLinkPhone, mapFirebaseAuthError, normalizePhoneNumber, confirmPhoneVerified, skipPhoneVerification } from '../../services/auth';
```

- [ ] **Step 2: Call `confirmPhoneVerified` on successful verify**

In `handleVerify` (starts line 188), inside the `try` block, right after the existing `lastOtpAt` Firestore update (lines 206-211), add:

```typescript
      confirmPhoneVerified().catch((e) => console.warn('[OTPScreen] confirmPhoneVerified failed (non-blocking):', e));
```

Fire-and-forget, matching the existing `.catch(() => {})` tolerance for the `lastOtpAt` write above it — a failure here shouldn't block the user's login, since `lastOtpAt` (already written) is what the 180-day gate actually checks for `verified` users.

- [ ] **Step 3: Add skip-eligibility state and the skip handler**

Add a new function inside the component, right after `sendOTP` (after line 117, before the `useEffect` that calls it on mount):

```typescript
  const showSkipOption = resendCount >= 1 && resendTimer <= (RESEND_COOLDOWN_SECONDS - 60);

  const handleSkipVerification = async (): Promise<void> => {
    try {
      setIsVerifying(true);
      await skipPhoneVerification();
      setForceOtp(false);
      await refreshFirebaseUser();
      await refreshUserDoc();
      carAlert.show(
        'info',
        t('auth.phoneVerification'),
        'ניתן להמשיך, אך תצטרך לאמת את הטלפון כדי לפרסם או לקבל משלוחים',
      );
    } catch (err: unknown) {
      const firebaseError = err as { code?: string; message?: string };
      setError(firebaseError.message || t('auth.otpError'));
    } finally {
      setIsVerifying(false);
    }
  };

  const confirmSkip = (): void => {
    carAlert.show('info', t('auth.phoneVerification'), 'להמשיך בלי אימות טלפון? לא תוכל לפרסם או לקבל משלוחים עד שנאמת אותך.', undefined);
  };
```

Note: `carAlert.show(type, title, message)` as used elsewhere in this file doesn't take a `buttons` array through the `useCarAlert` hook's `show` helper (only the raw `<CarAlert buttons={...} />` JSX prop does — check `useCarAlert`'s exact signature in `apps/mobile/src/components/CarAlert.tsx` before writing this step for real; if `show()` doesn't support buttons, render a second, dedicated confirm `<CarAlert>` in JSX instead, controlled by a local `showSkipConfirm` boolean state, with `buttons={[{text: 'ביטול', style: 'cancel', onPress: () => setShowSkipConfirm(false)}, {text: 'המשך בלי אימות', style: 'destructive', onPress: () => { setShowSkipConfirm(false); handleSkipVerification(); }}]}` — mirror whichever pattern this file's own `carAlert` usage actually supports.

- [ ] **Step 4: Render the skip link**

In the `resendSection` View (lines 324-340), add the skip link after the existing resend `TouchableOpacity`/text block, still inside `resendSection`:

```typescript
            {showSkipOption && (
              <TouchableOpacity onPress={confirmSkip} disabled={isVerifying} style={{ marginTop: 12 }}>
                <Text style={[styles.wrongNumberText, { color: colors.textTertiary, textDecorationLine: 'underline' }]}>
                  המשך בלי אימות
                </Text>
              </TouchableOpacity>
            )}
```

Same visual weight as the existing "wrong number" link (`styles.wrongNumberText`), not the more prominent `resendLink` style — matches the design decision that skip shouldn't visually compete with waiting for a legitimate SMS.

- [ ] **Step 5: Manual QA on a real device or simulator**

Per this project's CLAUDE.md testing rule, this step cannot be claimed complete without actually running it:
1. Trigger the OTP screen, let the initial send happen.
2. Tap resend once.
3. Wait until the skip link appears (~60s after the resend).
4. Tap it, confirm in the dialog, verify the app proceeds past the OTP screen.
5. Force-quit and relaunch the app — verify it does NOT show the OTP screen again (this is what Task 7 Step 3's gate change is for).
6. Attempt to post a delivery (sender) or express interest (driver) — verify it's rejected with the Hebrew message from Task 4, not a generic error.

- [ ] **Step 6: Commit**

```bash
git add apps/mobile/src/screens/auth/OTPScreen.tsx
git commit -m "feat(mobile): add self-serve skip-verification flow to OTPScreen"
```

---

### Task 10: Mobile — surface the `phone_unverified` rejection with a specific message

**Files:**
- Modify: `apps/mobile/src/hooks/useDelivery.ts`

**Interfaces:**
- Consumes: the `details: { reason: 'phone_unverified' }` HttpsError shape from Task 4.
- Produces: `mapCallableError` returns a specific, actionable message instead of the generic `failed-precondition` fallback when this reason is present.

- [ ] **Step 1: Add the specific-reason check**

In `apps/mobile/src/hooks/useDelivery.ts`, in `mapCallableError` (starts line 61), add a check before the generic `hebrewErrors` loop (before line 80's `// Check code field...` comment):

```typescript
  const details = raw?.details as { reason?: string } | undefined;
  if (details?.reason === 'phone_unverified') {
    return 'יש לאמת את מספר הטלפון שלך כדי להמשיך. ניתן לאמת מחדש בהגדרות.';
  }
```

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter mobile typecheck`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add apps/mobile/src/hooks/useDelivery.ts
git commit -m "feat(mobile): show specific message for phone_unverified rejection"
```

---

### Task 11: Admin — `clearPhoneVerification` service function + `AppUser` field

**Files:**
- Modify: `apps/admin/src/services/users.ts`

**Interfaces:**
- Consumes: existing `updateDoc`, `doc`, `collection`, `addDoc`, `Timestamp` imports (already present, lines 1-16).
- Produces: `AppUser.phoneVerification` field (mapped in `normalizeUser`), `clearPhoneVerification(userId: string, adminId: string): Promise<void>`. Task 12 calls it.

- [ ] **Step 1: Add the field to `AppUser` and `normalizeUser`**

In `apps/admin/src/services/users.ts`, add to the `AppUser` interface (after `kycRejectionReason: string | null;`, line 36):

```typescript
  phoneVerification: { status: string; skippedAt?: Timestamp } | null;
```

Add to `normalizeUser` (after `kycRejectionReason: data.kycRejectionReason ?? null,`, line 89):

```typescript
    phoneVerification: data.phoneVerification ?? null,
```

- [ ] **Step 2: Add `clearPhoneVerification`**

Add after `rejectKyc` (after line 217, before `suspendUser`):

```typescript
export async function clearPhoneVerification(userId: string, adminId: string): Promise<void> {
  await updateDoc(doc(db, 'users', userId), {
    phoneVerification: {
      status: 'admin_cleared',
      clearedBy: adminId,
      clearedAt: Timestamp.now(),
    },
    updatedAt: Timestamp.now(),
  });

  await addDoc(collection(db, 'adminActions'), {
    adminId,
    action: 'phone_verification_cleared',
    targetUserId: userId,
    details: {},
    timestamp: Timestamp.now(),
  });
}
```

This mirrors `updateKycStatus`'s exact shape (lines 176-209) — direct Firestore write gated by the existing `isAdmin()` Firestore rule (any authenticated admin already has blanket `update` access per `firestore.rules:89`), same as every other admin action in this file (`approveKyc`, `suspendUser`, `blockUser`). No new Cloud Function needed for this one, unlike `adminCreateUser` (Task 5), which requires the Admin SDK to create a Firebase Auth user — something the client SDK cannot do.

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @mooviz/admin build`
Expected: exits 0 (this script runs `tsc && vite build`).

- [ ] **Step 4: Commit**

```bash
git add apps/admin/src/services/users.ts
git commit -m "feat(admin): add clearPhoneVerification service function"
```

---

### Task 12: Admin — "Clear phone verification" button on `UserDetailPage.tsx`

**Files:**
- Modify: `apps/admin/src/pages/UserDetailPage.tsx`

**Interfaces:**
- Consumes: `clearPhoneVerification` (Task 11).
- Produces: satisfies spec goal 3 (admin can clear a stuck/skipped user via the admin panel).

- [ ] **Step 1: Import and add to the action type**

Update the import block (lines 9-16):

```typescript
import {
  approveKyc,
  rejectKyc,
  suspendUser,
  blockUser,
  reactivateUser,
  deleteUser,
  clearPhoneVerification,
} from '../services/users';
```

Update the `AdminAction` type (line 20):

```typescript
type AdminAction = 'approve_kyc' | 'reject_kyc' | 'suspend' | 'block' | 'reactivate' | 'delete' | 'clear_phone_verification' | null;
```

- [ ] **Step 2: Add the case to `executeAction`**

In the `switch (activeAction)` block (starts line 51), add before the `case 'delete':` branch:

```typescript
        case 'clear_phone_verification':
          await clearPhoneVerification(userId, admin.uid);
          break;
```

- [ ] **Step 3: Render the button**

In the action-buttons `<div className="flex gap-2">` (starts line 150), add after the existing `{user.status === 'active' && (...)}` block (find its closing, likely around line 170-180 based on the earlier `{user.kycStatus === 'pending' && (...)}` pattern at lines 151-166):

```typescript
            {user.phoneVerification?.status === 'skipped' && (
              <button
                onClick={() => setActiveAction('clear_phone_verification')}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
              >
                Clear Phone Verification
              </button>
            )}
```

- [ ] **Step 4: Typecheck and manual QA**

Run: `pnpm --filter @mooviz/admin build`
Expected: exits 0.

Manual QA (per CLAUDE.md testing rule — required before calling this done): start the admin dev server (`pnpm --filter @mooviz/admin dev`), open a test user's detail page with `phoneVerification.status === 'skipped'` (seed via the Firestore emulator or a dev-project doc), click "Clear Phone Verification," confirm the button disappears and the user's Firestore doc shows `status: 'admin_cleared'`.

- [ ] **Step 5: Commit**

```bash
git add apps/admin/src/pages/UserDetailPage.tsx
git commit -m "feat(admin): add Clear Phone Verification button to user detail page"
```

---

### Task 13: Admin — "unverified phone" badge + filter on `UsersPage.tsx`

**Files:**
- Modify: `apps/admin/src/pages/UsersPage.tsx`
- Modify: `apps/admin/src/services/users.ts` (client-side filter, matching the existing `driverUnlocked` pattern)

**Interfaces:**
- Consumes: `AppUser.phoneVerification` (Task 11).
- Produces: proactive triage — admins can spot the `skipped` backlog from the list view instead of opening profiles one at a time (this directly serves the "unblock stuck accounts" half of spec goal 3, per the user's own confirmation during design that both reactive-backlog and can't-register cases needed covering).

- [ ] **Step 1: Add the query param and client-side filter**

In `apps/admin/src/services/users.ts`, add to `UsersQueryParams` (after `driverUnlocked?: boolean;`, line 58):

```typescript
  /** When true, only return users with phoneVerification.status === 'skipped' */
  phoneUnverified?: boolean;
```

In `getUsers`, add after the existing `driverUnlocked` filter (lines 133-135):

```typescript
  if (params.phoneUnverified) {
    users = users.filter((u) => u.phoneVerification?.status === 'skipped');
  }
```

- [ ] **Step 2: Add the filter control and badge**

In `apps/admin/src/pages/UsersPage.tsx`, add a new state variable after `kycFilter` (line 36):

```typescript
  const [phoneUnverifiedFilter, setPhoneUnverifiedFilter] = useState(false);
```

Pass it through to `useUsers` (in the object at lines 45-50):

```typescript
    phoneUnverified: phoneUnverifiedFilter || undefined,
```

Add a checkbox filter control near the existing `<select>` filters (after the KYC filter `<select>` block, inside the same filter row):

```typescript
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input
            type="checkbox"
            checked={phoneUnverifiedFilter}
            onChange={(e) => setPhoneUnverifiedFilter(e.target.checked)}
          />
          טלפון לא מאומת
        </label>
```

Add a badge to the `activeMode` column's `render` function (lines 85-95ish), inside the existing `<div className="flex flex-wrap gap-1">`, after the `driverUnlocked` badge:

```typescript
          {user.phoneVerification?.status === 'skipped' && (
            <span className="inline-flex rounded-full px-2 py-0.5 text-xs font-medium bg-orange-100 text-orange-700">
              טלפון לא מאומת
            </span>
          )}
```

- [ ] **Step 3: Typecheck and manual QA**

Run: `pnpm --filter @mooviz/admin build`
Expected: exits 0.

Manual QA: with the dev server running, toggle the new checkbox filter, confirm only `skipped` users show; confirm the orange badge renders on skipped users' rows.

- [ ] **Step 4: Commit**

```bash
git add apps/admin/src/services/users.ts apps/admin/src/pages/UsersPage.tsx
git commit -m "feat(admin): add unverified-phone filter and badge to users list"
```

---

### Task 14: Admin — "Create user" form calling `adminCreateUser`

**Files:**
- Modify: `apps/admin/src/pages/UsersPage.tsx`

**Interfaces:**
- Consumes: `ConfirmDialog` (existing component, `apps/admin/src/components/ConfirmDialog.tsx`, supports a `children` prop for custom form content), `httpsCallable` from `firebase/functions` (new import — the admin app is a web app using the Firebase Web SDK, not `@react-native-firebase`; confirm the exact import path already used elsewhere in `apps/admin/src` for calling Cloud Functions before writing this — if no prior example exists in this codebase, use `import { getFunctions, httpsCallable } from 'firebase/functions';` with the existing initialized `app` instance from `apps/admin/src/services/firebase.ts`).
- Produces: satisfies spec goal 4 (admin creates a full account on behalf of a user who can't get the app working at all).

- [ ] **Step 1: Confirm the Firebase Functions Web SDK invocation pattern**

Before writing code, check `apps/admin/src/services/firebase.ts` for how `app`/`db` are initialized and whether any other file in `apps/admin/src` already calls a Cloud Function (grep for `httpsCallable` or `getFunctions` under `apps/admin/src`). If a pattern exists, use it exactly. If not, add to `apps/admin/src/services/firebase.ts`:

```typescript
import { getFunctions } from 'firebase/functions';
export const functions = getFunctions(app); // reuse the existing `app` export in this file
```

- [ ] **Step 2: Add state and the create-user handler**

In `apps/admin/src/pages/UsersPage.tsx`, add state after `phoneUnverifiedFilter` (from Task 13):

```typescript
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [createUserForm, setCreateUserForm] = useState({ fullName: '', phone: '', city: '', role: 'sender' as 'sender' | 'driver' });
  const [createUserError, setCreateUserError] = useState<string | null>(null);
  const [createUserLoading, setCreateUserLoading] = useState(false);
```

Add the handler:

```typescript
  async function handleCreateUser() {
    setCreateUserLoading(true);
    setCreateUserError(null);
    try {
      const { httpsCallable } = await import('firebase/functions');
      const { functions } = await import('../services/firebase');
      const call = httpsCallable(functions, 'adminCreateUser');
      await call(createUserForm);
      setShowCreateUser(false);
      setCreateUserForm({ fullName: '', phone: '', city: '', role: 'sender' });
    } catch (err) {
      setCreateUserError(err instanceof Error ? err.message : 'Failed to create user');
    } finally {
      setCreateUserLoading(false);
    }
  }
```

- [ ] **Step 3: Add the "+ Create User" button and dialog**

Add a button near the filter row:

```typescript
        <button
          onClick={() => setShowCreateUser(true)}
          className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700"
        >
          + Create User
        </button>
```

Add the dialog (using `ConfirmDialog`'s `children` prop, near wherever this page already renders its own dialogs — check the end of the component's JSX for an existing pattern to place it consistently):

```typescript
      <ConfirmDialog
        open={showCreateUser}
        onClose={() => setShowCreateUser(false)}
        onConfirm={handleCreateUser}
        title="Create User"
        message="Create a full account on behalf of a user who can't register themselves."
        confirmLabel="Create"
        variant="info"
        loading={createUserLoading}
      >
        <div className="space-y-3">
          {createUserError && <p className="text-sm text-red-600">{createUserError}</p>}
          <input
            className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
            placeholder="Full name"
            value={createUserForm.fullName}
            onChange={(e) => setCreateUserForm({ ...createUserForm, fullName: e.target.value })}
          />
          <input
            className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
            placeholder="+972501234567"
            value={createUserForm.phone}
            onChange={(e) => setCreateUserForm({ ...createUserForm, phone: e.target.value })}
          />
          <input
            className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
            placeholder="City"
            value={createUserForm.city}
            onChange={(e) => setCreateUserForm({ ...createUserForm, city: e.target.value })}
          />
          <select
            className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
            value={createUserForm.role}
            onChange={(e) => setCreateUserForm({ ...createUserForm, role: e.target.value as 'sender' | 'driver' })}
          >
            <option value="sender">Sender</option>
            <option value="driver">Driver</option>
          </select>
        </div>
      </ConfirmDialog>
```

- [ ] **Step 4: Typecheck and manual QA**

Run: `pnpm --filter @mooviz/admin build`
Expected: exits 0.

Manual QA: with the dev server + Firestore/Functions emulator running (or against the `mooviz-app-9b766` dev Firebase project — never `mooviz-prod` for this manual test), open the dialog, submit a valid form, confirm a new Firebase Auth user + Firestore doc appear with `phoneVerification.status === 'admin_created'`. Test the duplicate-phone rejection path too.

- [ ] **Step 5: Commit**

```bash
git add apps/admin/src/pages/UsersPage.tsx apps/admin/src/services/firebase.ts
git commit -m "feat(admin): add Create User form calling adminCreateUser"
```

---

### Task 15: Final verification — rebuild shared tarball, full test suite, all typechecks

**Files:** none (verification only)

- [ ] **Step 1: Rebuild the shared tarball** (required per this project's memory — functions resolve `@mooviz/shared` from a tarball at runtime, not the TypeScript path alias; a stale tarball passes the build but crashes at runtime with `undefined` for new fields)

```bash
cd shared && npm pack --pack-destination ../functions/
pnpm install
```

- [ ] **Step 2: Run the full functions test suite**

Run: `pnpm --filter @mooviz/functions test`
Expected: PASS — all tests from Tasks 2-6 plus the pre-existing suite, with the freshly-rebuilt tarball in place.

- [ ] **Step 3: Run the Firestore rules test suite**

Run: `pnpm --filter @mooviz/functions test:rules` (with the Firestore emulator running)
Expected: PASS.

- [ ] **Step 4: Typecheck every touched package**

```bash
pnpm --filter @mooviz/shared build
pnpm --filter @mooviz/functions build
pnpm --filter @mooviz/admin build
pnpm --filter mobile typecheck
```

Expected: all exit 0.

- [ ] **Step 5: Stop here — do not deploy**

This plan does not include `firebase deploy`. Deploying to `mooviz-prod` (or even the `mooviz-app-9b766` dev project) is a separate, explicitly-confirmed action outside this plan's scope, per this project's production-caution rule.

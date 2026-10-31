/**
 * useChat — listener error regression tests
 *
 * Guards against the v1.0.21 production crash:
 *   "TypeError: Cannot read property 'exists' of null"
 *
 * react-native-firebase's onSnapshot treats a SINGLE callback as the
 * node-style `(snapshot, error)` form, and on a listener error invokes it as
 * `callback(null, error)`. Any handler that dereferences the snapshot without
 * an explicit onError therefore throws a fatal, un-catchable (outside React)
 * TypeError. Firestore rules on `chats/{chatId}` return permission-denied —
 * not an empty snapshot — whenever the chat doc is missing, the user is not a
 * participant, or auth drops, so this path is reachable in normal use.
 */

import { renderHook, act } from '@testing-library/react-native';

import { useChat } from '../../hooks/useChat';

// Captured onSnapshot argument lists, keyed by listener target.
const mockListeners: { chatDoc: unknown[][]; messages: unknown[][] } = {
  chatDoc: [],
  messages: [],
};

// Signed-in user: useChat refuses to subscribe before auth is ready.
let mockCurrentUser: { uid: string } | null = { uid: 'u1' };
jest.mock('@react-native-firebase/auth', () => ({
  __esModule: true,
  default: () => ({ get currentUser() { return mockCurrentUser; } }),
}));
jest.mock('../../services/analytics', () => ({ recordError: jest.fn() }));

jest.mock('@react-native-firebase/firestore', () => {
  const messagesQuery = {
    orderBy: jest.fn(() => messagesQuery),
    limit: jest.fn(() => messagesQuery),
    onSnapshot: jest.fn((...args: unknown[]) => {
      mockListeners.messages.push(args);
      return jest.fn();
    }),
    doc: jest.fn(() => ({})),
  };

  const chatDocRef = {
    onSnapshot: jest.fn((...args: unknown[]) => {
      mockListeners.chatDoc.push(args);
      return jest.fn();
    }),
    collection: jest.fn(() => messagesQuery),
  };

  const firestoreFn = () => ({
    collection: jest.fn(() => ({ doc: jest.fn(() => chatDocRef) })),
    batch: jest.fn(() => ({
      set: jest.fn(),
      update: jest.fn(),
      commit: jest.fn(() => Promise.resolve()),
    })),
  });
  firestoreFn.FieldValue = { serverTimestamp: jest.fn(() => 'ts') };

  return { __esModule: true, default: firestoreFn };
});

/**
 * Mirrors react-native-firebase's own error dispatch
 * (parseSnapshotArgs + handleError): two functions => onError(error);
 * a single function => callback(null, error).
 */
function emitListenerError(args: unknown[], error: Error): void {
  const [first, second] = args;
  if (typeof first === 'function') {
    if (typeof second === 'function') {
      (second as (e: Error) => void)(error);
    } else {
      (first as (s: null, e: Error) => void)(null, error);
    }
  }
}

function emitSnapshot(args: unknown[], snapshot: unknown): void {
  const [first] = args;
  if (typeof first === 'function') {
    (first as (s: unknown, e: null) => void)(snapshot, null);
  }
}

describe('useChat listener error handling', () => {
  beforeEach(() => {
    mockListeners.chatDoc = [];
    mockListeners.messages = [];
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('survives a permission-denied error on the chat document listener', () => {
    renderHook(() => useChat('chat-1'));

    expect(mockListeners.chatDoc).toHaveLength(1);

    const error = new Error('firestore/permission-denied');
    expect(() => {
      act(() => {
        emitListenerError(mockListeners.chatDoc[0], error);
      });
    }).not.toThrow();
  });

  it('survives a permission-denied error on the messages listener', () => {
    const { result } = renderHook(() => useChat('chat-1'));

    expect(mockListeners.messages).toHaveLength(1);

    expect(() => {
      act(() => {
        emitListenerError(mockListeners.messages[0], new Error('firestore/permission-denied'));
      });
    }).not.toThrow();

    expect(result.current.messages).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it('still reads the closed flag from a successful chat document snapshot', () => {
    const { result } = renderHook(() => useChat('chat-1'));

    act(() => {
      emitSnapshot(mockListeners.chatDoc[0], {
        exists: true,
        data: () => ({ closed: true }),
      });
    });

    expect(result.current.isClosed).toBe(true);
  });

  it('exposes an error state on listener failure and re-subscribes on retry', () => {
    const { result } = renderHook(() => useChat('chat-1'));
    act(() => {
      emitListenerError(mockListeners.chatDoc[0], Object.assign(new Error('denied'), { code: 'firestore/permission-denied' }));
    });
    expect(result.current.error).toBe('firestore/permission-denied');

    const before = mockListeners.chatDoc.length;
    act(() => result.current.retry());
    expect(result.current.error).toBeNull();
    expect(mockListeners.chatDoc.length).toBe(before + 1);
  });

  it('does not subscribe before auth().currentUser exists', () => {
    mockCurrentUser = null;
    renderHook(() => useChat('chat-1'));
    expect(mockListeners.chatDoc).toHaveLength(0);
    expect(mockListeners.messages).toHaveLength(0);
    mockCurrentUser = { uid: 'u1' };
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { beginInquiryRead, beginInquiryRequest, clearInquirySession, discardInquiryConversation, finishInquiryRequest, getInquirySession, inquiryDrafts, inquiryEpochIsCurrent, inquiryReadIsCurrent, inquiryRequestIsCurrent, invalidateInquiryConversationReads, invalidateInquiryReads, savedInquiryRequest, setInquiryRecovery, setInquiryState } from "../src/lib/inquiry-session";

test("the full page and floating Ask share one request lock and stale completion cannot unlock a new account", () => {
  clearInquirySession();
  const first = beginInquiryRequest("execute")!;
  assert.equal(beginInquiryRequest("prepare"), null);
  assert.equal(beginInquiryRead(), null);
  inquiryDrafts.set("private-conversation", "private draft");
  clearInquirySession();
  assert.equal(inquiryDrafts.size, 0);
  assert.equal(inquiryEpochIsCurrent(first.epoch), false);
  assert.equal(inquiryRequestIsCurrent(first), false);
  const second = beginInquiryRequest("prepare")!;
  finishInquiryRequest(first);
  assert.equal(inquiryRequestIsCurrent(second), true);
  assert.equal(beginInquiryRequest("execute"), null);
  finishInquiryRequest(second);
  assert.ok(beginInquiryRead());
  clearInquirySession();
});

test("older reads across Ask instances cannot replace a newer read, generated answer, or cleared account", () => {
  clearInquirySession();
  const first = beginInquiryRead()!;
  const second = beginInquiryRead()!;
  assert.equal(inquiryReadIsCurrent(first), false);
  assert.equal(inquiryReadIsCurrent(second), true);
  const request = beginInquiryRequest("execute")!;
  assert.equal(inquiryReadIsCurrent(second), false);
  finishInquiryRequest(request);
  assert.equal(inquiryReadIsCurrent(second), false);
  const third = beginInquiryRead()!;
  assert.equal(inquiryReadIsCurrent(third), true);
  invalidateInquiryReads(); // A deliberate new/empty conversation is still an intent.
  assert.equal(inquiryReadIsCurrent(third), false);
  const fourth = beginInquiryRead()!;
  clearInquirySession();
  assert.equal(inquiryReadIsCurrent(fourth), false);
});

test("deletion fences a hidden surface's old read without blocking other conversations or a fresh restored read", () => {
  clearInquirySession();
  const hiddenRead = beginInquiryRead("conversation-b")!;
  invalidateInquiryConversationReads("conversation-a");
  assert.equal(inquiryReadIsCurrent(hiddenRead), true);
  invalidateInquiryConversationReads("conversation-b");
  assert.equal(inquiryReadIsCurrent(hiddenRead), false);
  setInquiryState({ conversation: { id: "conversation-a", title: "A", turns: [], lastTurnId: null } });
  const anotherRead = beginInquiryRead("conversation-b")!;
  assert.equal(discardInquiryConversation("conversation-a"), true);
  assert.equal(inquiryReadIsCurrent(anotherRead), true, "clearing a deleted current conversation must preserve another surface's read");
  const restoredRead = beginInquiryRead("conversation-b")!;
  assert.equal(inquiryReadIsCurrent(restoredRead), true);
  assert.equal(inquiryReadIsCurrent(hiddenRead), false);
  clearInquirySession();
  assert.equal(inquiryReadIsCurrent(restoredRead), false);
});

test("a confirmation keeps reads and other senders locked until its own execution or dismissal", () => {
  clearInquirySession();
  const prepared = beginInquiryRequest("prepare")!;
  assert.equal(beginInquiryRead(), null);
  assert.equal(beginInquiryRequest("execute"), null);
  assert.equal(beginInquiryRequest("execute", { ...prepared }), null);
  const executing = beginInquiryRequest("execute", prepared)!;
  assert.ok(executing);
  assert.equal(inquiryRequestIsCurrent(prepared), false);
  finishInquiryRequest(prepared);
  assert.equal(inquiryRequestIsCurrent(executing), true);
  finishInquiryRequest(executing);
  assert.ok(beginInquiryRead());
  clearInquirySession();
});

test("deleting the selected running conversation detaches late output without disturbing another conversation", () => {
  clearInquirySession();
  const conversation = { id: "running-conversation", title: "Running", turns: [], lastTurnId: null };
  setInquiryState({ conversation, question: "Question" });
  const executing = beginInquiryRequest("execute")!;
  assert.equal(discardInquiryConversation("another-conversation"), false);
  assert.equal(inquiryRequestIsCurrent(executing), true);
  assert.equal(getInquirySession().historyRevision, 1, "every mounted history list must refresh even when another conversation is deleted");
  assert.equal(getInquirySession().question, "Question");
  assert.equal(discardInquiryConversation(conversation.id), true);
  assert.equal(getInquirySession().historyRevision, 2);
  assert.equal(inquiryEpochIsCurrent(executing.epoch), true);
  assert.equal(getInquirySession().conversation, null);
  assert.equal(getInquirySession().question, "");
  const next = beginInquiryRequest("prepare")!;
  setInquiryState({ conversation }, executing);
  finishInquiryRequest(executing);
  assert.equal(getInquirySession().conversation, null);
  assert.equal(inquiryRequestIsCurrent(next), true);
  clearInquirySession();
  assert.equal(getInquirySession().historyRevision, 0);
});

test("browser recovery persistence contains only an opaque request id and is cleared at sign-out", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window"), storage = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { sessionStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } } });
  try {
    clearInquirySession();
    setInquiryRecovery({ id: "opaque-request", conversationId: "private-conversation", status: "stopped", question: "private question", answer: "private answer", scope: "personal", contextName: "private scope", canResume: true, errorCode: null });
    assert.equal(savedInquiryRequest(), "opaque-request");
    assert.deepEqual([...storage.values()], ["opaque-request"]);
    clearInquirySession();
    assert.equal(storage.size, 0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

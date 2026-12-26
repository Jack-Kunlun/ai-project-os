import { beginInquiryRequest, finishInquiryRequest, getInquirySession, inquiryRequestIsCurrent, inquiryDrafts, setInquiryRecovery, setInquiryState, type Conversation, type InquiryRecovery } from "./inquiry-session";
import { inquiryCodeFeedback, inquiryFailure, inquiryResponseError } from "./inquiry-errors";
import { createInquiryReveal } from "./inquiry-reveal";
import { inquiryRecoveryFeedback } from "./inquiry-recovery-feedback";

export type InquiryRecoveryResult = { request: InquiryRecovery; conversation?: Conversation };
const active = (status: InquiryRecovery["status"]) => status === "running" || status === "stopping";

/** A shared read-only poller survives either Ask surface unmounting. Never redispatches a model call. */
export async function recoverInquiryRequest(
  id: string, expectedConversationId?: string, mode: "restore" | "live" | "check" = "restore",
): Promise<void> {
  const explicit = mode === "check";
  let observedActive = false;
  const job = beginInquiryRequest("recover");
  if (!job) return;
  if (explicit) setInquiryState({ error: null, recoveryCheck: { id, state: "checking" } }, job);
  if (getInquirySession().recovery?.id !== id) setInquiryRecovery({ id, conversationId: expectedConversationId ?? "", status: "unknown", question: "", answer: "", scope: "all", contextName: "", errorCode: null, canResume: false }, job);
  let failures = 0;
  let reveal: ReturnType<typeof createInquiryReveal> | undefined, received = "";
  try {
    while (inquiryRequestIsCurrent(job)) {
      try {
        const response = await fetch(`/api/ask/requests/${encodeURIComponent(id)}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
        if (!response.ok) {
          if (inquiryRequestIsCurrent(job) && [401, 403, 404].includes(response.status)) {
            setInquiryRecovery(null, job);
            // A status lookup may be unavailable after source changes or deletion.
            // It must not erase an independently loaded conversation or a user's draft.
            setInquiryState(response.status === 404 ? { preview: null } : { conversation: null, question: "", preview: null }, job);
          }
          throw await inquiryResponseError(response, "无法读取本次生成状态。");
        }
        const result = await response.json() as InquiryRecoveryResult;
        if (!inquiryRequestIsCurrent(job)) return;
        if (result.request.id !== id) throw new Error("RECOVERY_ID_MISMATCH");
        const request = result.request;
        if (expectedConversationId && request.conversationId !== expectedConversationId) {
          setInquiryRecovery(null, job);
          if (explicit) throw new Error("RECOVERY_CONVERSATION_MISMATCH");
          return;
        }
        if (!result.conversation && (request.status === "succeeded" || getInquirySession().conversation?.id !== request.conversationId)) {
          const history = await fetch(`/api/ask/conversations/${encodeURIComponent(request.conversationId)}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
          if (!history.ok) throw await inquiryResponseError(history, "会话加载失败。");
          result.conversation = (await history.json()).conversation;
          if (!inquiryRequestIsCurrent(job)) return;
        }
        failures = 0;
        if (active(request.status)) observedActive = true;
        if (active(request.status) && typeof window !== "undefined") {
          if (!reveal || !request.answer.startsWith(received)) {
            reveal?.dispose();
            setInquiryState({ preview: { question: request.question, answer: "" } }, job);
            reveal = createInquiryReveal(job);
            reveal.buffer.append(request.answer); reveal.buffer.flush();
          } else reveal.buffer.append(request.answer.slice(received.length));
          received = request.answer;
        } else if (request.status === "succeeded" && reveal) {
          await reveal.buffer.finish(result.conversation?.turns.at(-1)?.answer ?? request.answer);
          if (!inquiryRequestIsCurrent(job)) return;
        }
        // Reading a saved failure is not a new failure. Keep the cause on its own turn.
        const notify = !explicit && (mode === "live" || observedActive);
        const draft = inquiryDrafts.get(request.conversationId);
        const keepDraft = explicit && (request.status !== "succeeded" || getInquirySession().question !== request.question);
        setInquiryRecovery(request.status === "succeeded" ? null : request, job);
        setInquiryState({
          ...(result.conversation ? { conversation: result.conversation } : {}),
          ...(keepDraft ? {} : {
            scope: request.scope, projectId: request.projectId ?? "", focusDocumentId: request.focusDocumentId,
            question: request.status === "succeeded" ? "" : draft ?? request.question,
          }),
          ...(active(request.status) && reveal ? {} : { preview: active(request.status) ? { question: request.question, answer: request.answer } : null }),
          error: notify && request.errorCode ? inquiryCodeFeedback(request.errorCode) ?? { summary: "本次回答未完成。", nextStep: "已保留问题，请查询原请求状态。" } : null,
          ...(explicit && getInquirySession().recoveryCheck?.id === id ? { recoveryCheck: { id, state: "complete" as const, checkedAt: Date.now(), feedback: inquiryRecoveryFeedback(request) } } : {}),
        }, job);
        if (request.status === "succeeded") {
          if (!keepDraft) inquiryDrafts.delete(request.conversationId);
          if (inquiryDrafts.get("new") === request.question) inquiryDrafts.delete("new");
        }
        if (!active(request.status)) return;
      } catch (cause) {
        if (!inquiryRequestIsCurrent(job)) return;
        if (explicit) {
          if (getInquirySession().recoveryCheck?.id === id) setInquiryState({ error: null, recoveryCheck: { id, state: "failed", checkedAt: Date.now(), feedback: { summary: "状态查询未完成。", nextStep: "暂时无法读取原请求，请稍后重新查询。此次查询没有重新发送问题。", code: inquiryFailure(cause, "状态查询未完成。").code } } }, job);
        } else if (!getInquirySession().error || getInquirySession().error?.code === "INQUIRY_CONNECTION_INTERRUPTED") setInquiryState({ error: inquiryFailure(cause, "暂时无法核对生成状态。") }, job);
        // Preserve the request pointer for an explicit retry, but never lock every new conversation offline.
        if (++failures >= 3 || !getInquirySession().recovery) return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally { reveal?.dispose(); finishInquiryRequest(job); }
}

export async function stopInquiryRequest(id: string): Promise<void> {
  const original = getInquirySession().request;
  const response = await fetch(`/api/ask/requests/${encodeURIComponent(id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "stop" }), signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await inquiryResponseError(response, "停止请求尚未确认，请核对状态。");
  // A stop acknowledgement is not a completed answer. Read the authoritative status next.
  if (original && !inquiryRequestIsCurrent(original)) return;
  if (getInquirySession().recovery?.id !== id) return;
  if (original) finishInquiryRequest(original);
  await recoverInquiryRequest(id, undefined, "live");
}

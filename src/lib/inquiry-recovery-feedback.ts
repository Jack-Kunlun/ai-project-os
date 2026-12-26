import type { InquiryRecovery } from "./inquiry-session";
import { inquiryCodeFeedback, type InquiryFeedback } from "./inquiry-errors";

export function inquiryRequestLabel(status?: string | null): string {
  switch (status) {
    case "prepared": return "尚未开始生成";
    case "running": return "正在生成";
    case "stopping": return "正在停止";
    case "stopped": return "已停止";
    case "failed": return "生成未完成";
    case "succeeded": return "已完成";
    default: return "结果待确认";
  }
}

export function inquiryTurnReason(request: InquiryRecovery): string | undefined {
  if (request.status !== "failed" || !request.errorCode) return undefined;
  if (request.errorCode === "AI_PLATFORM_TOKEN_EXPIRED") return "当时平台额度已过期。";
  if (request.errorCode === "AI_PLATFORM_TOKEN_EXHAUSTED") return "当时平台额度不足。";
  if (request.errorCode === "AI_PROVIDER_QUOTA_EXHAUSTED") return "当时模型供应商的余额或配额不足。";
  return inquiryCodeFeedback(request.errorCode)?.summary;
}

/** Describe the persisted result, never promise that querying will recreate an answer. */
export function inquiryRecoveryFeedback(request: InquiryRecovery): InquiryFeedback {
  if (request.status === "succeeded") return { summary: "查询完成：回答已完成。", nextStep: "完整回答已显示在会话中。" };
  if (request.status === "running" || request.status === "stopping") return {
    summary: request.status === "running" ? "查询完成：原请求仍在生成。" : "查询完成：原请求正在停止。",
    nextStep: "正在同步原请求，未重新提问。",
  };
  if (request.canResume) return { summary: "查询完成：已找回部分回答。", nextStep: "点击“继续回答”将发起新的计量请求；原请求的待核对额度仍保留。" };
  if (request.status === "prepared") return { summary: "查询完成：原请求尚未开始生成。", nextStep: "可核对问题和模型后重新发送。" };
  if (request.status === "unknown") return {
    summary: "查询完成：仍未取得完整结果。",
    nextStep: request.answer ? "已保留部分回答，当前无法继续。原请求及预留额度需管理员核对，查询不会重新生成。" : "服务器没有可恢复的回答。原请求及预留额度需管理员核对，查询不会重新生成。",
  };
  if (request.status === "failed" && request.errorCode === "AI_PROVIDER_QUOTA_EXHAUSTED") return {
    summary: "查询完成，原请求因模型供应商余额或配额不足而失败。",
    nextStep: "没有重新提问。请联系管理员核对供应商额度或切换可用模型。",
    code: request.errorCode,
  };
  return {
    summary: request.status === "stopped" ? "查询完成：原请求已停止。" : "查询完成：本次生成已结束，未保存完整回答。",
    nextStep: request.answer ? "部分回答已保留，当前无法继续。可在新会话提问，并另行计量。" : "没有可恢复的回答。可在新会话提问，并另行计量。",
    code: request.errorCode,
  };
}

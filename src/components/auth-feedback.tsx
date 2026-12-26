"use client";

import { useEffect, useRef, useState } from "react";
import { AppNotification } from "./lazy-app-notification";
import { UiErrorText, UiFeedbackText } from "./ui-error-text";

type Feedback = { kind: "field" | "error" | "status"; text: string };

export function useAuthFeedback(initial?: Feedback) {
  const [feedback, setFeedback] = useState<Feedback | undefined>(initial);
  const revision = useRef(0);
  const initialText = initial?.text;

  useEffect(() => {
    if (!initialText) return;
    // Consume the return message once, preserving the destination and any unrelated URL state.
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    url.searchParams.delete("oidc");
    url.searchParams.delete("password", "updated");
    url.searchParams.delete("phone", "updated");
    url.searchParams.delete("account", "closed");
    if (url.href !== window.location.href) window.history.replaceState(null, "", url.href);
  }, [initialText]);

  function clearFeedback() {
    revision.current++;
    setFeedback(undefined);
  }

  // A delayed failure belongs to the submitted draft, even if the same method is selected again.
  function beginSubmission() {
    clearFeedback();
    const submitted = revision.current;
    return (text: string, kind: "error" | "status" = "error") => {
      if (revision.current === submitted) setFeedback({ kind, text });
    };
  }

  function fieldError(text: string) {
    setFeedback({ kind: "field", text });
  }

  const status = feedback?.kind === "status";
  return {
    clearFeedback,
    beginSubmission,
    fieldError,
    validation: feedback?.kind === "field" ? (
      <span role="alert" className="block text-xs leading-5 text-app-danger-ink"><UiErrorText text={feedback.text} /></span>
    ) : null,
    notification: feedback && feedback.kind !== "field" ? (
      <AppNotification status={status} onClose={clearFeedback}>
        <div role={status ? "status" : "alert"} aria-atomic="true">
          {status ? <UiFeedbackText text={feedback.text} /> : <UiErrorText text={feedback.text} />}
        </div>
      </AppNotification>
    ) : null,
  };
}

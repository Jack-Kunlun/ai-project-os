"use client";

import type { ReactNode } from "react";
import { AppNotification } from "@/components/lazy-app-notification";
import { useTranslate } from "@/components/appearance-provider";
import type { InquiryFeedback } from "@/lib/inquiry-errors";
import styles from "./ask-client.module.css";

export function AskNotice({ feedback, status = false, autoDismiss = true, children, onClose }: {
  feedback: InquiryFeedback; status?: boolean; autoDismiss?: boolean; children?: ReactNode; onClose: () => void;
}) {
  const t = useTranslate();
  return <AppNotification data-inquiry-notification="" status={status} autoDismiss={autoDismiss} onClose={onClose}
    key={feedback.summary}>
    <div role={status ? "status" : "alert"} aria-atomic="true">
      <strong>{t(feedback.summary)}</strong>
      {feedback.nextStep ? <p>{t(feedback.nextStep)}</p> : null}
    </div>
    {children ? <div className={styles.noticeActions}>{children}</div> : null}
    {feedback.code ? <details className={styles.noticeDetails}><summary>{t("查看错误代码")}</summary><code>{feedback.code}</code></details> : null}
  </AppNotification>;
}

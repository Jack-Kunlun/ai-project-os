"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslate } from "@/components/appearance-provider";
import type { InquiryFeedback } from "@/lib/inquiry-errors";
import styles from "./ask-client.module.css";

const subscribe = () => () => {};
export function AskNotice({ feedback, status = false, autoDismiss = true, children, onClose }: {
  feedback: InquiryFeedback; status?: boolean; autoDismiss?: boolean; children?: ReactNode; onClose: () => void;
}) {
  const t = useTranslate(), close = useRef(onClose);
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  const notice = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const element = notice.current;
    if (!mounted || !element) return;
    element.showPopover();
    return () => { if (element.isConnected && element.matches(":popover-open")) element.hidePopover(); };
  }, [mounted]);
  useEffect(() => {
    if (!status || !autoDismiss || hovered) return;
    const timer = setTimeout(() => close.current(), 4500);
    return () => clearTimeout(timer);
  }, [feedback, hovered, status, autoDismiss]);
  if (!mounted) return null;
  return createPortal(<div ref={notice} popover="manual" className={styles.notification} data-kind={status ? "status" : "error"} data-inquiry-notification
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setHovered(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setHovered(false); }}>
    <button type="button" className={styles.noticeClose} aria-label={t("关闭提示")} onClick={onClose}>×</button>
    <div role={status ? "status" : "alert"} aria-atomic="true">
      <strong>{t(feedback.summary)}</strong>
      {feedback.nextStep ? <p>{t(feedback.nextStep)}</p> : null}
    </div>
    {children ? <div className={styles.noticeActions}>{children}</div> : null}
    {feedback.code ? <details><summary>{t("查看错误代码")}</summary><code>{feedback.code}</code></details> : null}
  </div>, document.body);
}

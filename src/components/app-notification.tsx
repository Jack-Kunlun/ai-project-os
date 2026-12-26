"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslate } from "@/components/appearance-provider";
import { ShellIcon } from "./shell-icon";
import styles from "./app-notification.module.css";

const subscribe = () => () => {};

type NotificationProps = {
  children: ReactNode;
  status?: boolean;
  autoDismiss?: boolean;
  onClose: () => void;
  [attribute: `data-${string}`]: string;
};

export function AppNotification({ children, status = false, autoDismiss = false, onClose, ...attributes }: NotificationProps) {
  const t = useTranslate();
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  const notice = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const element = notice.current;
    if (!element) return;
    // Keep the account and appearance controls usable, even on short, scrolled sign-in pages.
    const header = document.querySelector("header .appearance-controls-trigger")?.closest("header");
    const place = () => {
      const bottom = header?.getBoundingClientRect().bottom ?? 0;
      element.style.setProperty("--notice-top", `${Math.max(16, bottom + 8)}px`);
    };
    place();
    element.showPopover?.();
    const observer = new ResizeObserver(place);
    if (header) observer.observe(header);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", place);
      if (element.hidePopover && element.isConnected && element.matches(":popover-open")) element.hidePopover();
    };
  }, [mounted]);
  useEffect(() => {
    if (!status || !autoDismiss || hovered || focused) return;
    const timer = setTimeout(() => close.current(), 4500);
    return () => clearTimeout(timer);
  }, [hovered, focused, status, autoDismiss]);
  if (!mounted) return null;
  return createPortal(
    <div {...attributes} ref={notice} popover="manual" className={styles.notification}
      data-app-notification="" data-kind={status ? "status" : "error"}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
      <ShellIcon name={status ? "info" : "alert"} className={styles.icon} />
      <button type="button" className={styles.noticeClose} aria-label={t("关闭提示")} onClick={onClose}>×</button>
      {children}
    </div>,
    document.body,
  );
}

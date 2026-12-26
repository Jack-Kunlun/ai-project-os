"use client";

import { lazy, Suspense, type ComponentProps } from "react";

const Notification = lazy(() => import("./app-notification").then(module => ({ default: module.AppNotification })));

export function AppNotification(props: ComponentProps<typeof Notification>) {
  return <Suspense fallback={null}><Notification {...props} /></Suspense>;
}

"use client";

import { lazy, Suspense } from "react";
import type { GraphicCaptchaDialogProps } from "./graphic-captcha-dialog";

export type { GraphicCaptchaProof } from "./graphic-captcha-dialog";

const GraphicCaptchaDialog = lazy(() => import("./graphic-captcha-dialog").then(module => ({ default: module.GraphicCaptchaDialog })));

export function LazyGraphicCaptchaDialog(props: GraphicCaptchaDialogProps) {
  return <Suspense fallback={null}><GraphicCaptchaDialog {...props} /></Suspense>;
}

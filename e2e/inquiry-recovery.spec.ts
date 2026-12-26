import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedBrowserPersonalUser } from "./support/browser-fixtures";
import { signInR02Admin, signOutR02User, signInR02PersonalUser, expectR02NoAccessibilityViolations, expectR02NoHorizontalOverflow } from "./support/r02-admin-navigation";
import type { Conversation, InquiryRecovery } from "../src/lib/inquiry-session";

for (const surface of ["page", "floating"] as const) {
  test(`Ask ${surface} restores after reload, stops and explicitly continues; quota notification never blocks a new conversation`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize(surface === "page" ? { width: 1440, height: 900 } : { width: 390, height: 844 });
    await signInR02Admin(page); await signOutR02User(page);
    await signInR02PersonalUser(page, await seedBrowserPersonalUser(`recover-${randomUUID().slice(0, 8)}`, "RecoveryBrowser2026Password!"));
    // Exercise the real route guards before installing browser-only model fixtures.
    const origin = new URL(page.url()).origin, missingRequest = `${origin}/api/ask/requests/${randomUUID()}`;
    const missing = await page.request.get(missingRequest);
    expect(missing.status()).toBe(404); expect(missing.headers()["cache-control"]).toContain("no-store");
    expect((await page.request.post(missingRequest, { headers: { origin: "https://untrusted.invalid" }, data: { action: "stop" } })).status()).toBe(403);
    expect((await page.request.post(missingRequest, { headers: { origin }, data: { action: "resume" } })).status()).toBe(400);
    expect((await page.request.post(missingRequest, { headers: { origin }, data: { action: "stop" } })).status()).toBe(404);
    const anonymous = await page.context().browser()!.newContext();
    try { expect((await anonymous.request.get(missingRequest)).status()).toBe(401); }
    finally { await anonymous.close(); }
    const model = { providerName: "Recovery fixture", modelId: "isolated-recovery-model", quotaMultiplierBps: 10_000, maxOutputTokens: 2048 };
    const requests = new Map<string, InquiryRecovery>(), replies = new Map<string, ServerResponse>(), conversations = new Map<string, Conversation>();
    let providerOutOfCredit = false;
    let currentId = "", executeCount = 0, stopCount = 0, quota = false, expectNewConversation = false, rejectDelete = false;
    let statusGate: { id: string; wait: Promise<void> } | undefined, releaseStatus: (() => void) | undefined, statusReadStarted = false;
    let conversationGate: { id: string; wait: Promise<void> } | undefined, releaseConversation: (() => void) | undefined, conversationReadStarted = false;
    let deleteGate: { id: string; wait: Promise<void> } | undefined, releaseDelete: (() => void) | undefined, deleteStarted = false;
    const server = createServer((request, reply) => {
      const headers = { "access-control-allow-origin": new URL(page.url()).origin, "access-control-allow-credentials": "true" };
      if (request.method === "OPTIONS") { reply.writeHead(204, { ...headers, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type,accept" }); reply.end(); return; }
      reply.writeHead(200, { ...headers, "content-type": "application/x-ndjson", "cache-control": "no-store" }); reply.flushHeaders();
      replies.set(request.url!.slice(1), reply);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("FIXTURE_PORT_MISSING");
    const emit = (id: string, event: unknown) => replies.get(id)!.write(`${JSON.stringify(event)}\n`);
    const finish = (id: string, answer: string) => {
      const request = requests.get(id)!, conversation = conversations.get(request.conversationId)!;
      const turnId = randomUUID();
      conversation.turns.push({ id: turnId, sequence: conversation.turns.length + 1, scope: "all", contextName: request.contextName, question: request.question, answer, modelId: model.modelId, providerName: model.providerName, createdAt: new Date().toISOString(), citations: [] });
      conversation.lastTurnId = turnId; conversation.currentRequestId = null; request.status = "succeeded"; request.answer = answer;
      emit(id, { type: "complete", conversation }); replies.get(id)!.end();
    };
    try {
      await page.route("**/api/ask/sources*", route => route.fulfill({ json: { sources: [], model } }));
      await page.route("**/api/ask/conversations?*", route => {
        const deleted = new URL(route.request().url()).searchParams.get("view") === "deleted";
        const rows = [...conversations.values()].filter(item => !!item.deleted === deleted).map(item => ({ ...item, turnCount: item.turns.length, status: item.currentRequestId ? requests.get(item.currentRequestId)?.status : null }));
        return route.fulfill({ json: { conversations: rows, pagination: { page: 1, totalPages: 1, total: rows.length } } });
      });
      await page.route(/\/api\/ask\/conversations\/[^/?]+$/, async route => {
        const conversation = conversations.get(new URL(route.request().url()).pathname.split("/").at(-1)!)!;
        if (route.request().method() === "PATCH") {
          if (rejectDelete) return route.fulfill({ status: 404, json: { error: { code: "UNIFIED_QUESTION_HISTORY_UNAVAILABLE" } } });
          const { expectedRevision, ...patch } = route.request().postDataJSON();
          expect(expectedRevision).toBe(conversation.presentationRevision ?? 0);
          Object.assign(conversation, patch, { presentationRevision: expectedRevision + 1 });
          if (deleteGate?.id === conversation.id) { deleteStarted = true; await deleteGate.wait; }
          return route.fulfill({ json: { presentation: { id: conversation.id, ...(patch.deleted === true ? {} : { title: conversation.title, pinned: false, archived: false }), deleted: conversation.deleted, presentationRevision: conversation.presentationRevision } } });
        }
        const snapshot = structuredClone(conversation);
        if (conversationGate?.id === conversation.id) { conversationReadStarted = true; await conversationGate.wait; }
        return route.fulfill({ json: { conversation: snapshot } });
      });
      await page.route("**/api/ask/requests/*", async route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!, request = requests.get(id)!;
        if (route.request().method() === "POST") { expect(route.request().postDataJSON()).toEqual({ action: "stop" }); stopCount++; request.status = "stopped"; request.canResume = true; request.errorCode = "UNIFIED_QUESTION_STOPPED"; replies.get(id)?.end(); }
        const snapshot = { request: structuredClone(request), conversation: structuredClone(conversations.get(request.conversationId)) };
        if (route.request().method() === "GET" && statusGate?.id === id) { statusReadStarted = true; await statusGate.wait; }
        return route.fulfill({ json: snapshot });
      });
      await page.route("**/api/ask/turns", route => {
        const body = route.request().postDataJSON();
        if (body.phase === "prepare") {
          if (expectNewConversation) { expect(body.conversationId).toBeUndefined(); expectNewConversation = false; }
          const previous = body.resumeFromConfirmationId ? requests.get(body.resumeFromConfirmationId)! : undefined;
          if (previous) { expect(previous.status).toBe("stopped"); expect(body.question).toBe(previous.question); }
          const id = randomUUID(), conversationId = body.conversationId ?? randomUUID(); currentId = id;
          if (!conversations.has(conversationId)) conversations.set(conversationId, { id: conversationId, title: body.question, turns: [], lastTurnId: null });
          const request: InquiryRecovery = { id, conversationId, status: "running", question: body.question, answer: previous?.answer ?? "", scope: "all", contextName: "全量可访问内容", errorCode: null, canResume: false };
          requests.set(id, request); conversations.get(conversationId)!.currentRequestId = id;
          return route.fulfill({ json: { confirmation: { confirmationId: id, conversationId, ...model, billing: { mode: "platform", ...model }, sources: [], contextName: request.contextName, expectedLastTurnId: body.expectedLastTurnId, resumeAnswer: previous?.answer } } });
        }
        executeCount++;
        if (providerOutOfCredit) {
          const code = "AI_PROVIDER_QUOTA_EXHAUSTED";
          Object.assign(requests.get(body.challengeId)!, { status: "failed", errorCode: code });
          return route.fulfill({ status: 402, json: { error: { code, message: "untrusted upstream text" } } });
        }
        if (quota) {
          Object.assign(requests.get(body.challengeId)!, { status: "failed", errorCode: "AI_PLATFORM_TOKEN_EXHAUSTED" });
          return route.fulfill({ status: 429, json: { error: { code: "AI_PLATFORM_TOKEN_EXHAUSTED", message: "untrusted upstream text" } } });
        }
        return route.continue({ url: `http://127.0.0.1:${address.port}/${body.challengeId}` });
      });
      await page.goto(surface === "page" ? "/ask" : "/dashboard");
      const open = async () => { if (surface === "floating") await page.locator(".inquiry-launcher").click(); };
      await open();
      const view = surface === "page" ? page.locator("[data-ask-page]") : page.getByRole("dialog", { name: "智能问答悬浮窗", exact: true });
      await expect(view).toContainText(model.modelId);
      const input = view.getByRole("textbox", { name: "输入问题", exact: true });
      await input.fill("需要可以恢复的回答"); await view.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => replies.has(currentId)).toBe(true);
      const firstId = currentId, partial = "已经保存的部分回答。";
      await expect(view.getByRole("button", { name: "停止生成", exact: true })).toHaveCount(0);
      await expect(view.locator("[data-inquiry-preview]")).toContainText("正在准备资料…");
      emit(firstId, { type: "started" });
      await expect(view.getByRole("button", { name: "停止生成", exact: true })).toBeEnabled();
      requests.get(firstId)!.answer = partial; emit(firstId, { type: "delta", text: partial });
      await expect(view.locator("[data-inquiry-preview]")).toContainText("已经保存");
      await page.reload(); await open();
      await expect(view.locator("[data-inquiry-preview]")).toContainText(partial);
      expect(executeCount).toBe(1);
      await view.getByRole("button", { name: "停止生成", exact: true }).click();
      await expect(view.locator("[data-inquiry-recovery]")).toContainText(partial);
      await expect(view.getByRole("button", { name: "继续回答", exact: true })).toBeEnabled();
      expect(stopCount).toBe(1); expect(executeCount).toBe(1);
      await page.locator("[data-inquiry-notification]").getByRole("button", { name: "关闭提示", exact: true }).click();
      await expectR02NoAccessibilityViolations(page, `${surface} stopped`);
      await view.getByRole("button", { name: "继续回答", exact: true }).click();
      await expect.poll(() => executeCount).toBe(2); await expect.poll(() => replies.has(currentId)).toBe(true);
      expect(currentId).not.toBe(firstId);
      emit(currentId, { type: "delta", text: "接着完成后续内容。" }); finish(currentId, `${partial}接着完成后续内容。`);
      await expect(view.locator("[data-inquiry-preview]")).toHaveCount(0);
      await expect(view.getByRole("article", { name: "第 1 轮", exact: true })).toContainText(`${partial}接着完成后续内容。`);
      const before = await view.locator('[aria-label="会话内容"]').boundingBox();
      providerOutOfCredit = true;
      await input.fill("供应商余额不足");
      await view.getByRole("button", { name: "发送", exact: true }).click();
      const providerNotice = page.locator("[data-inquiry-notification]");
      await expect(providerNotice.getByRole("alert")).toContainText("模型供应商的余额或配额不足");
      await expect(providerNotice.getByRole("link", { name: "查看额度与账单" })).toHaveCount(0);
      await expect(input).toBeEnabled();
      await expect(view.locator("[data-inquiry-recovery]")).toContainText("当时模型供应商的余额或配额不足。");
      const beforeProviderCheck = executeCount;
      await providerNotice.getByRole("button", { name: "查询最新状态" }).click();
      await expect(providerNotice.getByRole("status")).toContainText("原请求因模型供应商余额或配额不足而失败");
      await expect(providerNotice).toContainText("没有重新提问");
      await expect(providerNotice.getByRole("link")).toHaveCount(0);
      expect(executeCount).toBe(beforeProviderCheck);
      await page.screenshot({ path: info.outputPath(`${surface}-provider-quota-check.png`), fullPage: true });
      await providerNotice.getByRole("button", { name: "关闭提示" }).click();
      providerOutOfCredit = false;
      quota = true; await input.fill("测试额度不足"); await view.getByRole("button", { name: "发送", exact: true }).click();
      await expect(page.locator("[data-inquiry-notification]").getByRole("alert")).toContainText("平台额度不足");
      await expect(page.locator("[data-inquiry-notification]").getByRole("link", { name: "查看额度与账单", exact: true })).toHaveAttribute("href", "/credits");
      await expect(input).toBeEnabled();
      const notification = page.locator("[data-inquiry-notification]");
      const noticeBox = (await notification.boundingBox())!;
      const headerBottom = await page.locator("header").filter({ has: page.locator(".appearance-controls-trigger") })
        .evaluate(header => header.getBoundingClientRect().bottom);
      expect(noticeBox.y).toBeCloseTo(Math.max(16, headerBottom + 8), 0);
      if (surface === "page") await page.locator(".header-avatar").click({ trial: true });
      expect(page.viewportSize()!.width - noticeBox.x - noticeBox.width).toBeGreaterThanOrEqual(15);
      expect(page.viewportSize()!.width - noticeBox.x - noticeBox.width).toBeLessThanOrEqual(17);
      expect(await notification.evaluate(element => element.matches(":popover-open"))).toBe(true);
      const after = await view.locator('[aria-label="会话内容"]').boundingBox();
      expect(Math.abs(after!.height - before!.height)).toBeLessThan(3);
      await expectR02NoHorizontalOverflow(page, `${surface} quota notification`);
      await expectR02NoAccessibilityViolations(page, `${surface} quota notification`);
      await page.screenshot({ path: info.outputPath(`${surface}-quota-notification.png`), fullPage: true });
      await page.locator("[data-inquiry-notification]").getByRole("button", { name: "关闭提示", exact: true }).click();
      statusGate = { id: currentId, wait: new Promise<void>(resolve => { releaseStatus = resolve; }) };
      await view.locator("[data-inquiry-recovery]").getByRole("button", { name: "查询最新状态", exact: true }).click();
      await expect.poll(() => statusReadStarted).toBe(true);
      await expect(page.locator("[data-inquiry-notification]")).toContainText("正在查询原请求");
      await expect(view.getByRole("button", { name: "新建会话", exact: true })).toBeEnabled();
      await view.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(view.locator("[data-inquiry-recovery]")).toHaveCount(0);
      quota = false; expectNewConversation = true;
      if (surface === "page") await expect(page).toHaveURL(/\/ask$/u);
      await expect(view.getByRole("article", { name: "第 1 轮", exact: true })).toHaveCount(0);
      await input.fill("新会话仍可使用"); await view.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => replies.has(currentId)).toBe(true); releaseStatus!(); statusGate = undefined;
      finish(currentId, "新会话正常完成。");
      await expect(view.getByRole("article", { name: "第 1 轮", exact: true })).toContainText("新会话正常完成。");

      const terminalId = randomUUID(), terminalConversation = randomUUID(), terminalTitle = "旧请求没有完整回答";
      conversations.set(terminalConversation, { id: terminalConversation, title: terminalTitle, turns: [], lastTurnId: null, currentRequestId: terminalId });
      requests.set(terminalId, { id: terminalId, conversationId: terminalConversation, status: "unknown", question: terminalTitle, answer: "", scope: "all", contextName: "全量可访问内容", errorCode: "UNIFIED_QUESTION_PROVIDER_UNCERTAIN", canResume: false });
      if (surface === "floating") await view.getByRole("button", { name: "展开最近会话", exact: true }).click();
      const rail = view.getByRole("complementary", { name: "最近会话", exact: true });
      await rail.getByRole("textbox", { name: "搜索历史会话", exact: true }).fill(terminalTitle);
      const row = rail.getByRole("button").filter({ hasText: terminalTitle });
      await expect(row).toContainText("结果待确认");
      await expect(rail).not.toContainText("可恢复");
      await row.click();
      const saved = view.locator("[data-inquiry-recovery]");
      await expect(saved).toContainText("服务器没有可恢复的回答");
      await expect(page.locator("[data-inquiry-notification]")).toHaveCount(0);
      await input.fill("核对状态前另写的草稿");
      const beforeChecks = executeCount;
      await saved.getByRole("button", { name: "查询最新状态", exact: true }).click();
      await expect(page.locator("[data-inquiry-notification]")).toContainText("查询完成：仍未取得完整结果");
      await expect(page.locator("[data-inquiry-notification]")).toContainText("查询时间");
      await expect(input).toHaveValue("核对状态前另写的草稿");
      expect(executeCount).toBe(beforeChecks);
      await page.screenshot({ path: info.outputPath(`${surface}-unknown-query-result.png`), fullPage: true });
      const menu = rail.getByRole("button", { name: `会话操作 · ${terminalTitle}`, exact: true });
      rejectDelete = true;
      await menu.click(); await page.getByRole("button", { name: "移至回收站", exact: true }).click();
      await expect(page.locator("[data-inquiry-notification]")).toContainText("会话不存在或当前不可访问");
      await expect(row).toBeVisible();
      await expect(saved).toBeVisible();
      rejectDelete = false;
      await menu.click(); await page.getByRole("button", { name: "移至回收站", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect(saved).toHaveCount(0);
      if (surface === "page") await expect(page).toHaveURL(/\/ask$/u);
      await rail.getByRole("combobox", { name: "会话列表", exact: true }).selectOption("deleted");
      await expect(row).toBeVisible(); await row.click();
      await expect(view).toContainText("此会话位于回收站");
      await expect(page.locator("[data-inquiry-notification]")).toHaveCount(0);
      await menu.click(); await page.getByRole("button", { name: "恢复会话", exact: true }).click();
      await expect(row).toHaveCount(0);
      await rail.getByRole("combobox", { name: "会话列表", exact: true }).selectOption("active");
      await expect(row).toBeVisible();
      expect(executeCount).toBe(beforeChecks);

      Object.assign(requests.get(terminalId)!, { status: "failed", errorCode: "AI_PLATFORM_TOKEN_EXPIRED" });
      await row.click();
      await expect(saved).toContainText("当时平台额度已过期。");
      await expect(page.locator("[data-inquiry-notification]")).toHaveCount(0);
      expect(executeCount).toBe(beforeChecks);

      const loadingId = randomUUID(), loadingTurnId = randomUUID(), loadingTitle = "加载中的会话也可以删除";
      conversations.set(loadingId, { id: loadingId, title: loadingTitle, turns: [{ id: loadingTurnId, sequence: 1, scope: "all", contextName: "全量可访问内容", question: loadingTitle, answer: "删除前的历史回答", modelId: model.modelId, providerName: model.providerName, createdAt: new Date().toISOString(), citations: [] }], lastTurnId: loadingTurnId });
      conversationGate = { id: loadingId, wait: new Promise<void>(resolve => { releaseConversation = resolve; }) };
      await rail.getByRole("textbox", { name: "搜索历史会话", exact: true }).fill(loadingTitle);
      await rail.getByRole("button").filter({ hasText: loadingTitle }).click();
      await expect.poll(() => conversationReadStarted).toBe(true);
      await rail.getByRole("button", { name: `会话操作 · ${loadingTitle}`, exact: true }).click();
      await page.getByRole("button", { name: "移至回收站", exact: true }).click();
      await expect(view).not.toContainText("正在打开完整会话");
      const lateRead = page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith(`/api/ask/conversations/${loadingId}`));
      releaseConversation!(); conversationGate = undefined;
      await (await lateRead).finished();
      await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
      await expect(view).not.toContainText(loadingTitle);
      if (surface === "page") await expect(page).toHaveURL(/\/ask$/u);

      await rail.getByRole("textbox", { name: "搜索历史会话", exact: true }).fill("");
      await view.getByRole("button", { name: "新建会话", exact: true }).click();
      const runningTitle = "生成中也可以删除";
      await input.fill(runningTitle); await view.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => replies.has(currentId)).toBe(true);
      const deletedRequest = currentId, deletedConversation = requests.get(deletedRequest)!.conversationId;
      const stoppedBeforeDeletion = stopCount;
      emit(deletedRequest, { type: "started" });
      emit(deletedRequest, { type: "delta", text: "尚在生成的部分回答" });
      await expect(view.locator("[data-inquiry-preview]")).toContainText("尚在生成");
      const runningMenu = rail.getByRole("button", { name: `会话操作 · ${runningTitle}`, exact: true });
      await expect(runningMenu).toBeEnabled();
      await runningMenu.click();
      await page.getByRole("button", { name: "移至回收站", exact: true }).click();
      await expect(view.locator("[data-inquiry-preview]")).toHaveCount(0);
      await expect(runningMenu).toHaveCount(0);
      await expect(input).toBeEnabled();
      expect(conversations.get(deletedConversation)!.deleted).toBe(true);
      await input.fill("删除后继续新问题"); await view.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => currentId !== deletedRequest && replies.has(currentId)).toBe(true);
      finish(deletedRequest, "旧请求的延迟完成不应重新打开已删除会话。");
      finish(currentId, "新问题正常完成。");
      await expect(view.getByRole("article", { name: "第 1 轮", exact: true })).toContainText("新问题正常完成");
      await expect(view).not.toContainText("旧请求的延迟完成");
      expect(stopCount).toBe(stoppedBeforeDeletion);

      if (surface === "floating") {
        await view.getByRole("button", { name: "新建会话", exact: true }).click();
        await expect(input).toBeFocused();
        const handoffId = randomUUID(), handoffTitle = "跨页面删除不能被隐藏浮窗重新打开";
        conversations.set(handoffId, { ...conversations.get(loadingId)!, id: handoffId, title: handoffTitle, deleted: false, presentationRevision: 0 });
        conversationReadStarted = false;
        conversationGate = { id: handoffId, wait: new Promise<void>(resolve => { releaseConversation = resolve; }) };
        await rail.getByRole("textbox", { name: "搜索历史会话", exact: true }).fill(handoffTitle);
        await expect(rail.getByRole("textbox", { name: "搜索历史会话", exact: true })).toHaveValue(handoffTitle);
        await expect(input).toHaveValue("");
        await rail.getByRole("button").filter({ hasText: handoffTitle }).click();
        await expect.poll(() => conversationReadStarted).toBe(true);
        await page.getByRole("link", { name: "在完整页面打开", exact: true }).click();
        await expect(page).toHaveURL(/\/ask$/u);
        const full = page.locator("[data-ask-page]"), fullRail = full.getByRole("complementary", { name: "最近会话", exact: true });
        deleteGate = { id: handoffId, wait: new Promise<void>(resolve => { releaseDelete = resolve; }) };
        await fullRail.getByRole("button", { name: `会话操作 · ${handoffTitle}`, exact: true }).click();
        await page.getByRole("button", { name: "移至回收站", exact: true }).click();
        await expect.poll(() => deleteStarted).toBe(true);
        await page.getByRole("button", { name: "打开导航", exact: true }).click();
        await page.getByRole("link", { name: "工作台", exact: true }).click();
        await expect(page).toHaveURL(/\/dashboard$/u);
        await expect(full).toHaveCount(0);
        const lateDelete = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/ask/conversations/${handoffId}`));
        const refreshedFloatingHistory = page.waitForResponse(response => {
          const url = new URL(response.url());
          return response.request().method() === "GET" && url.pathname === "/api/ask/conversations" && url.searchParams.get("search") === handoffTitle;
        });
        releaseDelete!(); deleteGate = undefined;
        await (await lateDelete).finished();
        await (await refreshedFloatingHistory).finished();
        await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
        const lateHandoff = page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith(`/api/ask/conversations/${handoffId}`));
        releaseConversation!(); conversationGate = undefined;
        await (await lateHandoff).finished();
        await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
        await open();
        await expect(rail.getByRole("button").filter({ hasText: handoffTitle })).toHaveCount(0);
        await expect(view.locator('section[aria-label="会话"]')).not.toContainText(handoffTitle);
        await expect(view.locator('section[aria-label="会话"]')).not.toContainText("删除前的历史回答");
        quota = true;
        await view.getByRole("textbox", { name: "输入问题", exact: true }).fill("切换页面的额度提示只出现一次");
        await view.getByRole("button", { name: "发送", exact: true }).click();
        await expect(page.locator("[data-inquiry-notification]")).toHaveCount(1);
        await expect(page.locator("[data-inquiry-notification]")).toContainText("平台额度不足");
        await expect(page.getByRole("link", { name: "在完整页面打开", exact: true })).toHaveAttribute("aria-disabled", "false");
        // The top-layer notice overlaps this mobile toolbar; keyboard navigation
        // keeps the notice open so the handoff can verify its single owner.
        await page.getByRole("link", { name: "在完整页面打开", exact: true }).focus();
        await page.getByRole("link", { name: "在完整页面打开", exact: true }).press("Enter");
        await expect(page).toHaveURL(/\/ask\?conversation=/u);
        await expect(page.locator("[data-inquiry-notification]")).toHaveCount(1);
        await expect(page.locator("[data-inquiry-notification]")).toContainText("平台额度不足");
        await page.locator("[data-inquiry-notification]").getByRole("button", { name: "关闭提示", exact: true }).click();
        // Returning via navigation while the floating lookup is still pending
        // keeps its workspace mounted, but the full page owns the notification.
        await page.getByRole("button", { name: "打开导航", exact: true }).click();
        await page.getByRole("link", { name: "智能问答", exact: true }).click();
        await expect(page).toHaveURL(/\/ask$/u);
        await page.getByRole("button", { name: "打开导航", exact: true }).click();
        await page.getByRole("link", { name: "工作台", exact: true }).click();
        await open();
        statusReadStarted = false;
        statusGate = { id: currentId, wait: new Promise<void>(resolve => { releaseStatus = resolve; }) };
        await view.locator("[data-inquiry-recovery]").getByRole("button", { name: "查询最新状态", exact: true }).click();
        await expect.poll(() => statusReadStarted).toBe(true);
        await page.goBack();
        await expect(page).toHaveURL(/\/ask$/u);
        await expect(page.locator("[data-ask-page]")).toBeVisible();
        await expect(page.locator("[data-inquiry-notification]")).toHaveCount(1);
        await expect(page.locator("[data-inquiry-notification]")).toContainText("正在查询原请求");
        releaseStatus!(); statusGate = undefined;
        await expect(page.locator("[data-inquiry-notification]")).toContainText("查询完成");
        await expect(page.locator("[data-inquiry-notification]")).toHaveCount(1);
      }
    } finally { releaseStatus?.(); releaseConversation?.(); releaseDelete?.(); for (const reply of replies.values()) reply.end(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
}

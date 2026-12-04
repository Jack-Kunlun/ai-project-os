import "dotenv/config";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { activateCanonicalSignupGrant } from "./account-entitlement-test-helper";
import { createVerifiedProviderFixture } from "./platform-provider-fixture";
import { createSecureMasterKeyFixture } from "./secure-master-key-fixture";
import { getDb } from "../src/lib/db";
import { grantProjectMembership, grantWorkspaceMembership, revokeProjectMembership } from "../src/lib/membership-governance";
import { createBootstrapSignupOfferPolicy } from "../src/lib/platform-grant-offer-policy-service";
import { getUserTokenUsagePage, parseUserTokenUsageFilter } from "../src/lib/user-token-usage";
import { readSystemOverviewAnalytics } from "../src/lib/system-overview";
import {
  activatePlatformDefaultAiRoute,
  createPlatformDefaultAiRoute,
  validatePlatformDefaultAiRoute,
} from "../src/lib/platform-default-ai-routes";
import { createPersonalKnowledgeDocument, revisePersonalKnowledgeDocument } from "../src/lib/personal-knowledge-service";
import {
  executeUnifiedQuestion,
  getUnifiedQuestionRequest,
  stopUnifiedQuestionRequest,
  getUnifiedQuestionConversation,
  listUnifiedQuestionConversations,
  updateUnifiedQuestionPresentation,
  prepareUnifiedQuestion,
  UnifiedQuestionError,
} from "../src/lib/unified-question-service";

import { reconcileStaleUnifiedQuestionRequests } from "../src/lib/unified-question-recovery";
import { AiEntitlementError, reservePlatformTokens, releasePlatformTokenReservation } from "../src/lib/ai-entitlements";

const shouldRun = process.env.UNIFIED_QUESTION_POSTGRES_GATE === "1";

function unifiedCode(error: unknown): string | null {
  return error instanceof UnifiedQuestionError || error instanceof AiEntitlementError ? error.code : null;
}

function totalAnalyticsValue(
  analytics: Awaited<ReturnType<typeof readSystemOverviewAnalytics>>,
  key: "platformTokens" | "unknownCalls",
): number {
  return analytics.trends.days30.reduce((total, row) => {
    const value = row[key];
    if (value === null) throw new Error(`30-day ${key} aggregate must be available; null is not a zero result`);
    return total + value;
  }, 0);
}

test("unified question migration installs guards and hides entire histories after source-project revocation", { skip: !shouldRun }, async () => {
  const db = getDb();
  try {
    const triggers = await db.$queryRaw<Array<{ triggerName: string }>>(Prisma.sql`
      SELECT t.tgname AS "triggerName"
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname = ANY(${[
        "UnifiedQuestionConversation_head_guard",
        "UnifiedQuestionTurn_insert_guard",
        "UnifiedQuestionTurn_head_evidence_guard",
        "UnifiedQuestionTurn_immutable_guard",
        "UnifiedQuestionConfirmation_transition_guard",
        "UnifiedQuestionAudit_transition_guard",
        "PlatformTokenReservation_unified_question_guard",
        "PlatformTokenReservation_unified_runtime_evidence_guard",
      ]}::text[])
      ORDER BY t.tgname
    `);
    assert.deepEqual(triggers.map((row) => row.triggerName), [
      "PlatformTokenReservation_unified_question_guard",
      "PlatformTokenReservation_unified_runtime_evidence_guard",
      "UnifiedQuestionAudit_transition_guard",
      "UnifiedQuestionConfirmation_transition_guard",
      "UnifiedQuestionConversation_head_guard",
      "UnifiedQuestionTurn_head_evidence_guard",
      "UnifiedQuestionTurn_immutable_guard",
      "UnifiedQuestionTurn_insert_guard",
    ]);

    const reservationChecks = await db.$queryRaw<Array<{ definition: string }>>(Prisma.sql`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = '"PlatformTokenReservation"'::regclass
        AND conname = 'PlatformTokenReservation_raw_billing_check'
    `);
    assert.equal(reservationChecks.length, 1);
    assert.match(reservationChecks[0]!.definition, /unifiedQuestionConfirmationId/u);
    assert.match(reservationChecks[0]!.definition, /unified-question:/u);

    const confirmationForeignKey = await db.$queryRaw<Array<{ definition: string }>>(Prisma.sql`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = '"PlatformTokenReservation"'::regclass
        AND conname = 'PlatformTokenReservation_unified_question_confirmation_fkey'
    `);
    assert.equal(confirmationForeignKey.length, 1);
    assert.match(confirmationForeignKey[0]!.definition, /FOREIGN KEY \("userId", "unifiedQuestionConfirmationId"\)/u);
    assert.match(confirmationForeignKey[0]!.definition, /REFERENCES "UnifiedQuestionConfirmation"\("ownerUserId", id\)/u);

    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const adminId = randomUUID();
    const ownerId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const conversationId = randomUUID();
    const firstTurnId = randomUUID();
    const secondTurnId = randomUUID();
    const admin = { id: adminId, role: "admin" as const, accountAccessVersion: 1 };
    const owner = { id: ownerId, role: "user" as const, accountAccessVersion: 1 };
    await db.appUser.createMany({ data: [
      { id: adminId, username: `uq_admin_${suffix}`, role: "admin" },
      { id: ownerId, username: `uq_owner_${suffix}`, role: "user" },
    ] });
    await db.$transaction(async (tx) => {
      await tx.workspace.create({ data: { id: workspaceId, name: `Unified Q&A ${suffix}`, slug: `unified-qa-${suffix}`, createdById: adminId } });
      await grantWorkspaceMembership(tx, { workspaceId, userId: adminId, role: "owner", actorId: adminId, reason: "unified_question_postgres_gate" });
      await grantWorkspaceMembership(tx, { workspaceId, userId: ownerId, role: "member", actorId: adminId, reason: "unified_question_postgres_gate" });
      await tx.project.create({ data: { id: projectId, workspaceId, name: `Unquoted source ${suffix}`, slug: `unquoted-source-${suffix}` } });
    });
    await db.$transaction(async (tx) => {
      await grantProjectMembership(tx, { projectId, workspaceId, userId: adminId, role: "owner", actorId: adminId, reason: "unified_question_postgres_gate" });
      await grantProjectMembership(tx, { projectId, workspaceId, userId: ownerId, role: "viewer", actorId: adminId, reason: "unified_question_postgres_gate" });
    });
    const provider = await createVerifiedProviderFixture({
      name: `Unified Q&A gate ${suffix}`, kind: "deepseek", apiKey: `unified-question-gate-${suffix}`,
      generationModelId: "deepseek-v4-flash", visionModelId: null, embeddingModelId: null, embeddingDimensions: null,
    }, admin, db);

    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
      await tx.unifiedQuestionConversation.create({ data: { id: conversationId, ownerUserId: ownerId, title: null } });
      await tx.unifiedQuestionTurn.create({ data: {
        id: firstTurnId, ownerUserId: ownerId, conversationId, sequence: 1, scope: "all", projectId: null,
        contextName: "全量可访问内容", question: "项目资料是否参与本轮？", answer: "unquoted-source-answer-marker",
        modelId: provider.defaultGenerationModelId!, providerName: provider.name, providerConnectionId: provider.id,
        citations: [], projectIds: [projectId],
      } });
      await tx.unifiedQuestionConversation.update({ where: { id: conversationId }, data: {
        headTurnId: firstTurnId, headSequence: 1, version: 1, title: "项目资料是否参与本轮？",
      } });
    });
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
      await tx.unifiedQuestionTurn.create({ data: {
        id: secondTurnId, ownerUserId: ownerId, conversationId, sequence: 2, scope: "personal", projectId: null,
        contextName: "个人空间", question: "切换个人范围后继续。", answer: "second-personal-turn-marker",
        modelId: provider.defaultGenerationModelId!, providerName: provider.name, providerConnectionId: provider.id,
        citations: [], projectIds: [],
      } });
      await tx.unifiedQuestionConversation.update({ where: { id: conversationId }, data: {
        headTurnId: secondTurnId, headSequence: 2, version: 2,
      } });
    });

    const beforeRevocation = await getUnifiedQuestionConversation(conversationId, owner, db) as {
      conversation: { turns: Array<{ scope: string; citations: unknown }> };
    };
    assert.deepEqual(beforeRevocation.conversation.turns.map((turn) => turn.scope), ["all", "personal"]);
    assert.deepEqual(beforeRevocation.conversation.turns[0]!.citations, []);
    const visibleSearch = await listUnifiedQuestionConversations({ search: "unquoted-source-answer-marker" }, owner, db) as {
      conversations: Array<{ id: string }>;
      pagination: { total: number };
    };
    assert.equal(visibleSearch.pagination.total, 1);
    assert.equal(visibleSearch.conversations[0]?.id, conversationId);

    const original = await db.unifiedQuestionConversation.findUniqueOrThrow({ where: { id: conversationId } });
    const renamed = await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 0, title: `已核对的会话 ${suffix}` }, owner, db);
    assert.equal(renamed.presentation.presentationRevision, 1);
    assert.equal(renamed.presentation.pinned, false);
    assert.deepEqual(await db.unifiedQuestionConversation.findUniqueOrThrow({ where: { id: conversationId } }), original,
      "display changes never rewrite the immutable title, head, version or last-question timestamp");
    const displaySearch = await listUnifiedQuestionConversations({ search: `已核对的会话 ${suffix}` }, owner, db) as {
      conversations: Array<{ id: string; title: string; usage: { status: string; requestCount: number; totalTokens: number | null } }>;
    };
    assert.equal(displaySearch.conversations[0]?.title, `已核对的会话 ${suffix}`);
    assert.equal(displaySearch.conversations[0]?.usage.status, "unknown");
    assert.equal(displaySearch.conversations[0]?.usage.requestCount, 2, "legacy turns remain explicitly unknown");
    assert.equal(displaySearch.conversations[0]?.usage.totalTokens, null);
    const pinned = await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 1, pinned: true }, owner, db);
    assert.equal(pinned.presentation.pinned, true);
    assert.equal(pinned.presentation.title, `已核对的会话 ${suffix}`);
    await assert.rejects(() => updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 1, title: "旧窗口的修改" }, owner, db),
      (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_CONFLICT");
    const competing = await Promise.allSettled([
      updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 2, pinned: false }, owner, db),
      updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 2, title: "另一个窗口" }, owner, db),
    ]);
    assert.equal(competing.filter(row => row.status === "fulfilled").length, 1);
    assert.equal(competing.filter(row => row.status === "rejected" && unifiedCode(row.reason) === "UNIFIED_QUESTION_CONFLICT").length, 1);
    await assert.rejects(() => db.unifiedQuestionPresentationRevision.updateMany({ where: { conversationId }, data: { pinned: false } }));
    const otherId = randomUUID();
    await db.appUser.create({ data: { id: otherId, username: `uq_other_${suffix}`, role: "user" } });
    await assert.rejects(() => updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 3, pinned: true },
      { id: otherId, role: "user", accountAccessVersion: 1 }, db), (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    const reopened = await getUnifiedQuestionConversation(conversationId, owner, db) as { conversation: { presentationRevision: number; turns: unknown[] } };
    assert.equal(reopened.conversation.presentationRevision, 3);
    assert.deepEqual(reopened.conversation.turns, beforeRevocation.conversation.turns, "renaming preserves complete questions, answers and citation snapshots");

    const newerId = randomUUID(), newerTurn = randomUUID();
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
      await tx.unifiedQuestionConversation.create({ data: { id: newerId, ownerUserId: ownerId } });
      await tx.unifiedQuestionTurn.create({ data: { id: newerTurn, ownerUserId: ownerId, conversationId: newerId, sequence: 1,
        scope: "project", projectId, projectIds: [projectId], contextName: "稍新的项目会话", question: "稍新的会话", answer: "保留原始依据",
        modelId: provider.defaultGenerationModelId!, providerName: provider.name, providerConnectionId: provider.id, citations: [] } });
      await tx.unifiedQuestionConversation.update({ where: { id: newerId }, data: { title: "稍新的会话", headTurnId: newerTurn, headSequence: 1, version: 1 } });
    });
    await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 3, pinned: true }, owner, db);
    const pinnedList = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string }> };
    assert.equal(pinnedList.conversations[0]?.id, conversationId, "pinned histories precede newer unpinned histories");

    const stableTurns = (await getUnifiedQuestionConversation(conversationId, owner, db) as { conversation: { turns: unknown[] } }).conversation.turns;
    const lifecycleList = async (view: "active" | "archived" | "deleted") =>
      (await listUnifiedQuestionConversations({ view }, owner, db) as { conversations: { id: string }[] }).conversations.map(row => row.id);
    await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 4, archived: true }, owner, db);
    assert.ok(!(await lifecycleList("active")).includes(conversationId));
    assert.ok((await lifecycleList("archived")).includes(conversationId));
    await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 5, deleted: true }, owner, db);
    assert.ok(!(await lifecycleList("archived")).includes(conversationId));
    assert.ok((await lifecycleList("deleted")).includes(conversationId));
    await assert.rejects(() => prepareUnifiedQuestion({ phase: "prepare", conversationId, expectedLastTurnId: secondTurnId,
      scope: "personal", question: "回收站会话不能继续外发", clientKey: `trash-${suffix}` }, owner, db),
      (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 6, deleted: false }, owner, db);
    assert.ok((await lifecycleList("archived")).includes(conversationId), "restore preserves the prior archive state");
    await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 7, archived: false }, owner, db);
    assert.ok((await lifecycleList("active")).includes(conversationId));
    assert.ok(!(await lifecycleList("deleted")).includes(conversationId));
    assert.deepEqual(await db.unifiedQuestionConversation.findUniqueOrThrow({ where: { id: conversationId } }), original);
    assert.deepEqual((await getUnifiedQuestionConversation(conversationId, owner, db) as { conversation: { turns: unknown[] } }).conversation.turns, stableTurns,
      "archive, trash and restore never alter immutable questions, answers or citation snapshots");

    await db.$transaction((tx) => revokeProjectMembership(tx, projectId, ownerId, workspaceId, {
      actorId: adminId, reason: "unified_question_postgres_gate_revocation",
    }));

    const hiddenSearch = await listUnifiedQuestionConversations({ search: "unquoted-source-answer-marker" }, owner, db) as {
      conversations: Array<{ id: string }>;
      pagination: { total: number };
    };
    assert.equal(hiddenSearch.pagination.total, 0);
    assert.deepEqual(hiddenSearch.conversations, []);
    const hiddenList = await listUnifiedQuestionConversations({}, owner, db) as {
      conversations: Array<{ id: string }>;
      pagination: { total: number };
    };
    assert.equal(hiddenList.pagination.total, 0);
    assert.deepEqual(hiddenList.conversations, []);
    await assert.rejects(() => updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 3, pinned: true }, owner, db),
      (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    await assert.rejects(() => updateUnifiedQuestionPresentation(conversationId,
      { expectedRevision: 8, deleted: true, title: "不可通过删除绕过来源权限" }, owner, db),
    (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    await assert.rejects(() => updateUnifiedQuestionPresentation(conversationId,
      { expectedRevision: 0, deleted: true }, { id: otherId, role: "user", accountAccessVersion: 1 }, db),
    (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    const beforeDeletionPresentation = await db.unifiedQuestionPresentationRevision.findFirstOrThrow({
      where: { ownerUserId: owner.id, conversationId }, orderBy: { revision: "desc" },
    });
    const trashResult = await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 0, deleted: true }, owner, db);
    assert.deepEqual(Object.keys(trashResult.presentation).sort(), ["deleted", "id", "presentationRevision"],
      "deletion-only response does not return protected presentation or conversation content");
    assert.equal(trashResult.presentation.deleted, true);
    assert.equal(trashResult.presentation.presentationRevision, 9);
    const repeatedTrash = await updateUnifiedQuestionPresentation(conversationId, { expectedRevision: 0, deleted: true }, owner, db);
    assert.equal(repeatedTrash.presentation.presentationRevision, 9, "stale repeated deletion is idempotent");
    const latestPresentation = await db.unifiedQuestionPresentationRevision.findFirstOrThrow({
      where: { ownerUserId: owner.id, conversationId }, orderBy: { revision: "desc" },
    });
    assert.equal(latestPresentation.title, beforeDeletionPresentation.title);
    assert.equal(latestPresentation.pinned, beforeDeletionPresentation.pinned);
    assert.equal(latestPresentation.archived, beforeDeletionPresentation.archived);
    assert.equal(latestPresentation.deleted, true);
    const hiddenDeletedList = await listUnifiedQuestionConversations({ view: "deleted" }, owner, db) as {
      conversations: Array<{ id: string }>; pagination: { total: number };
    };
    assert.deepEqual(hiddenDeletedList.conversations, [], "deletion does not expose revoked project histories in the list");
    await assert.rejects(() => getUnifiedQuestionConversation(conversationId, owner, db), (error: unknown) =>
      error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
    await assert.rejects(() => prepareUnifiedQuestion({
      phase: "prepare", conversationId, expectedLastTurnId: secondTurnId, scope: "personal",
      question: "撤权后的后续请求应失败", clientKey: `uq-postgres-gate-${suffix}`,
    }, owner, db), (error: unknown) =>
      error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
  } finally {
    await db.$disconnect();
  }
});

test(
  "unified question persists real multi-scope turns once, fences stale confirmations, and holds uncertain dispatches",
  { skip: !shouldRun ? "UNIFIED_QUESTION_POSTGRES_GATE=1 is required" : false },
  async () => {
    if (typeof process.env.DATABASE_URL !== "string" || process.env.DATABASE_URL.length === 0) {
      throw new Error("UNIFIED_QUESTION_POSTGRES_DATABASE_URL_REQUIRED");
    }
    const db = getDb();
    await db.$connect();
    const fixtureDb = process.env.MIGRATOR_DATABASE_URL
      ? new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.MIGRATOR_DATABASE_URL }) })
      : db;
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const admin = { id: randomUUID(), role: "admin" as const, accountAccessVersion: 1 };
    const owner = { id: randomUUID(), role: "user" as const, accountAccessVersion: 1 };
    const workspaceId = randomUUID();
    const firstProjectId = randomUUID();
    const secondProjectId = randomUUID();
    const originalFetch = globalThis.fetch;
    const originalMasterKeyPath = process.env.AI_PROJECT_OS_MASTER_KEY_FILE;
    const keyFixture = await createSecureMasterKeyFixture();
    let dispatches = 0;
    let providerOutcome: "success" | "unknown" | "invalidCitation" | "invalidModelOutput" | "streamEof" | "intermediateUsage" = "success";
    const personalOriginal = "青松迁移方案：先核对备份，再验证切换并保留回滚窗口。";
    const personalRevisionOne = "青松迁移方案更新：核对备份、验证切换，保留完整回滚窗口。";
    const personalRevisionTwo = "青松迁移方案再次更新：确认备份、演练切换并保留审批记录。";
    const firstQuestion = "请说明青松迁移方案的回滚步骤";
    const projectQuestion = "请说明银杏交付计划";
    const headQuestion = "青松迁移方案之后如何验证";
    const staleSourceQuestion = "青松迁移方案的审批要点是什么";
    // Put a distinct keyword for each fixture in the bounded lexical query;
    // this gate verifies dispatch provenance, not semantic query expansion.
    const allQuestion = "青松、银杏、紫藤的迁移交付评审如何协作";
    const unknownQuestion = "请说明青松迁移方案的验证步骤";
    process.env.AI_PROJECT_OS_MASTER_KEY_FILE = keyFixture.path;

    async function createProjectSource(projectId: string, externalRef: string, contentText: string): Promise<string> {
      const contentHash = createHash("sha256").update(contentText, "utf8").digest("hex");
      const source = await fixtureDb.projectSource.create({
        data: {
          projectId,
          kind: "document",
          originScope: "project",
          projectRepositoryLinkId: null,
          sourceIdentity: randomUUID(),
          revisionKey: randomUUID(),
          externalRef,
          contentText,
          contentHash,
          manualContentDedupeKey: null,
        },
        select: { id: true },
      });
      return source.id;
    }

    type Prepared = {
      confirmation: {
        confirmationId: string;
        conversationId: string;
        expectedLastTurnId: string | null;
        billing: { estimatedChargedTokens: number };
        resumeAnswer?: string;
        resumeFromConfirmationId?: string;
        sources: Array<{ id: string; scope: string; projectId?: string; content: string }>;
      };
    };
    type Conversation = {
      conversation: {
        id: string;
        lastTurnId: string | null;
        turns: Array<{
          id: string;
          sequence: number;
          scope: string;
          projectId: string | null;
          question: string;
          answer: string;
          citations: unknown;
        }>;
      };
    };

    try {
      const shanghaiBoundaryEnd = new Date("2026-09-03T01:00:00.000Z");
      const boundaryBefore = await readSystemOverviewAnalytics(db, shanghaiBoundaryEnd);
      await fixtureDb.appUser.createMany({ data: [
        { id: randomUUID(), username: `uq_boundary_before_${suffix}`, role: "user", createdAt: new Date("2026-09-02T15:59:59.999Z") },
        { id: randomUUID(), username: `uq_boundary_after_${suffix}`, role: "user", createdAt: new Date("2026-09-02T16:00:00.000Z") },
      ] });
      const boundaryAfter = await readSystemOverviewAnalytics(db, shanghaiBoundaryEnd);
      assert.equal(boundaryAfter.today.date, "2026-09-03");
      assert.ok(boundaryBefore.today.newUsers !== null && boundaryAfter.today.newUsers !== null);
      assert.equal(boundaryAfter.today.newUsers - boundaryBefore.today.newUsers, 1,
        "UTC 16:00 belongs to the next Shanghai calendar day");
      const previousDayBefore = boundaryBefore.trends.days30.find((row) => row.date === "2026-09-02")?.newUsers;
      const previousDayAfter = boundaryAfter.trends.days30.find((row) => row.date === "2026-09-02")?.newUsers;
      assert.ok(typeof previousDayBefore === "number" && typeof previousDayAfter === "number");
      assert.equal(
        previousDayAfter - previousDayBefore,
        1,
        "the millisecond before UTC 16:00 remains on the prior Shanghai calendar day",
      );
      await fixtureDb.appUser.createMany({ data: [
        { id: admin.id, username: `uq_service_admin_${suffix}`, role: "admin" },
        { id: owner.id, username: `uq_service_owner_${suffix}`, role: "user" },
      ] });
      if (await fixtureDb.platformGrantOfferPolicy.count() === 0) {
        await fixtureDb.$transaction((tx) => createBootstrapSignupOfferPolicy(tx, admin.id));
      }
      const provider = await createVerifiedProviderFixture({
        name: `Unified question service ${suffix}`,
        kind: "openai",
        apiKey: `synthetic-unified-question-${suffix}`,
        generationModelId: "gpt-4.1-mini",
        visionModelId: null,
        embeddingModelId: null,
        embeddingDimensions: null,
      }, admin, fixtureDb);
      const routeDraft = await createPlatformDefaultAiRoute({
        operation: "generateWithContext",
        providerConnectionId: provider.id,
        modelId: "gpt-4.1-mini",
        maxOutputTokens: 256,
        quotaMultiplierBps: 10_000,
      }, admin, fixtureDb);
      const validatedRoute = await validatePlatformDefaultAiRoute(routeDraft.id, admin, fixtureDb, routeDraft.updatedAt);
      await activatePlatformDefaultAiRoute(validatedRoute.id, admin, fixtureDb, validatedRoute.updatedAt);
      await activateCanonicalSignupGrant(fixtureDb, { userId: owner.id, actorId: owner.id });

      await db.$transaction(async (tx) => {
        await tx.workspace.create({
          data: { id: workspaceId, name: `Unified question ${suffix}`, slug: `uq-service-${suffix}`, createdById: admin.id },
        });
        await grantWorkspaceMembership(tx, {
          workspaceId, userId: admin.id, role: "owner", actorId: admin.id, reason: "unified_question_service_gate",
        });
        await grantWorkspaceMembership(tx, {
          workspaceId, userId: owner.id, role: "member", actorId: admin.id, reason: "unified_question_service_gate",
        });
        await tx.project.create({
          data: { id: firstProjectId, workspaceId, name: `银杏交付 ${suffix}`, slug: `uq-first-${suffix}` },
        });
        await tx.project.create({
          data: { id: secondProjectId, workspaceId, name: `紫藤评审 ${suffix}`, slug: `uq-second-${suffix}` },
        });
      });
      await db.$transaction(async (tx) => {
        for (const projectId of [firstProjectId, secondProjectId]) {
          await grantProjectMembership(tx, {
            projectId, workspaceId, userId: admin.id, role: "owner", actorId: admin.id,
            reason: "unified_question_service_gate",
          });
          await grantProjectMembership(tx, {
            projectId, workspaceId, userId: owner.id, role: "editor", actorId: admin.id,
            reason: "unified_question_service_gate",
          });
        }
      });
      await createProjectSource(firstProjectId, "银杏交付计划", "银杏交付计划：核对里程碑、验收清单和交接责任人。");
      await createProjectSource(secondProjectId, "紫藤风险评审", "紫藤风险评审：记录风险结论、缓解措施和发布决策。");
      const personalDocument = await createPersonalKnowledgeDocument({
        title: "青松迁移方案", content: personalOriginal,
      }, owner, db);

      globalThis.fetch = async (input, init) => {
        dispatches += 1;
        const url = String(input);
        assert.match(url, /\/chat\/completions$/u, "only the isolated fake provider endpoint is used");
        if (providerOutcome === "unknown") throw new Error("synthetic network loss after dispatch");
        const request = JSON.parse(String(init?.body)) as {
          stream?: boolean;
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        assert.equal(request.model, "gpt-4.1-mini");
        const userMessage = request.messages.find((message) => message.role === "user");
        assert.ok(userMessage);
        const payload = JSON.parse(userMessage.content) as {
          currentQuestion: string;
          completeHistory: Array<{ question: string; answer: string }>;
          currentTurnEvidence: Array<{ id: string; scope: string; projectId: string | null; content: string }>;
        };
        let citationId: string | undefined = payload.currentTurnEvidence[0]?.id;
        if (payload.currentQuestion === allQuestion) {
          const sentProjectIds = [...new Set(payload.currentTurnEvidence
            .flatMap((source) => source.scope === "project" && source.projectId !== null ? [source.projectId] : []))].sort();
          assert.deepEqual(sentProjectIds, [firstProjectId, secondProjectId].sort());
          assert.ok(payload.currentTurnEvidence.some((source) => source.projectId === firstProjectId
            && source.content.includes("银杏交付计划")));
          assert.ok(payload.currentTurnEvidence.some((source) => source.projectId === secondProjectId
            && source.content.includes("紫藤风险评审")));
          assert.ok(payload.currentTurnEvidence.some((source) => source.scope === "personal"));
          const firstProjectEvidence = payload.currentTurnEvidence.find((source) => source.projectId === firstProjectId);
          assert.ok(firstProjectEvidence);
          citationId = firstProjectEvidence.id;
          assert.ok(payload.completeHistory.length >= 3, "the request carries the complete prior conversation");
          assert.equal(payload.completeHistory[0]?.question, firstQuestion);
          assert.equal(payload.completeHistory[0]?.answer, "统一问答模型答案-1");
        }
        if (citationId === undefined) throw new Error("UNIFIED_QUESTION_TEST_CITATION_REQUIRED");
        if (request.stream) {
          const encoder = new TextEncoder();
          let step = 0;
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (step++ === 0) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"answer":"统一问答' }, finish_reason: null }], ...(providerOutcome === "intermediateUsage" ? { usage: { prompt_tokens: 10, completion_tokens: 2 } } : {}) })}\n\n`));
              } else {
                await firstPreviewReceived;
                if (providerOutcome === "streamEof") { controller.close(); return; }
                const remainder = providerOutcome === "invalidModelOutput" ? "" : `模型答案-${dispatches}","citations":["${providerOutcome === "invalidCitation" ? "s8" : citationId}"]}`;
                const finalUsage = providerOutcome === "intermediateUsage" ? "" : `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 32, completion_tokens: 12 } })}\n\n`;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: remainder }, finish_reason: "stop" }] })}\n\n${finalUsage}data: [DONE]\n\n`));
                controller.close();
              }
            },
          }), { headers: { "content-type": "text/event-stream", "x-request-id": `uq-${dispatches}` } });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            answer: `统一问答模型答案-${dispatches}`,
            citations: [citationId],
          }) } }],
          usage: { prompt_tokens: 32, completion_tokens: 12 },
        }), { status: 200, headers: { "content-type": "application/json", "x-request-id": `uq-${dispatches}` } });
      };

      const firstInput = {
        phase: "prepare" as const,
        expectedLastTurnId: null,
        scope: "personal" as const,
        focusDocumentId: personalDocument.id,
        question: firstQuestion,
        clientKey: `uq-first-${randomUUID()}`,
      };
      const firstPrepared = await prepareUnifiedQuestion(firstInput, owner, db) as Prepared;
      const firstReplay = await prepareUnifiedQuestion(firstInput, owner, db) as Prepared;
      const firstConfirmation = firstPrepared.confirmation;
      assert.equal(firstReplay.confirmation.confirmationId, firstConfirmation.confirmationId);
      assert.equal(firstReplay.confirmation.conversationId, firstConfirmation.conversationId);
      assert.equal(firstConfirmation.sources.length, 1);
      assert.equal(firstConfirmation.sources[0]?.scope, "personal");
      const personalSnapshotContent = `青松迁移方案\n${personalOriginal}`;
      assert.equal(firstConfirmation.sources[0]?.content, personalSnapshotContent);
      assert.equal(dispatches, 0, "prepare and client-key replay never dispatch");

      const firstExecute = {
        phase: "execute" as const,
        conversationId: firstConfirmation.conversationId,
        expectedLastTurnId: null,
        scope: "personal" as const,
        focusDocumentId: personalDocument.id,
        question: firstQuestion,
        clientKey: firstInput.clientKey,
        confirmationId: firstConfirmation.confirmationId,
      };
      const analyticsWindowEnd = new Date(Date.now() + 60 * 60 * 1_000);
      const analyticsBeforeFirstDispatch = await readSystemOverviewAnalytics(db, analyticsWindowEnd);
      let releaseFirstPreview!: () => void;
      const firstPreviewReceived = new Promise<void>(resolve => { releaseFirstPreview = resolve; });
      const firstPreviews: string[] = [];
      const onFirstPreview = (text: string) => { firstPreviews.push(text); releaseFirstPreview(); };
      const duplicateExecutions = await Promise.allSettled([
        executeUnifiedQuestion(firstExecute, owner, db, onFirstPreview),
        executeUnifiedQuestion(firstExecute, owner, db, onFirstPreview),
      ]);
      assert.equal(firstPreviews[0], "统一问答", "partial answer arrives while the provider is still waiting to send the final chunk");
      const firstSuccesses = duplicateExecutions.filter((result) => result.status === "fulfilled");
      const firstFailures = duplicateExecutions.filter((result) => result.status === "rejected");
      assert.equal(firstSuccesses.length, 1, "same-head duplicate execution appends one turn");
      assert.equal(firstFailures.length, 1);
      const duplicateFailureCode = firstFailures[0]?.status === "rejected" ? unifiedCode(firstFailures[0].reason) : null;
      assert.ok(duplicateFailureCode === "UNIFIED_QUESTION_CONFIRMATION_CONSUMED"
        || duplicateFailureCode === "UNIFIED_QUESTION_CONFLICT", "duplicate admission returns a stable conflict code");
      assert.equal(dispatches, 1, "duplicate execute results in one provider dispatch");
      const firstSuccessAudit = await db.unifiedQuestionAudit.findFirstOrThrow({
        where: { ownerUserId: owner.id, confirmationId: firstConfirmation.confirmationId },
        select: { status: true, inputTokens: true, outputTokens: true, usageKnown: true, completedAt: true },
      });
      assert.equal(firstSuccessAudit.status, "succeeded");
      assert.equal(firstSuccessAudit.inputTokens, 32);
      assert.equal(firstSuccessAudit.outputTokens, 12);
      assert.equal(firstSuccessAudit.usageKnown, true);
      const sessionUsage = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string; usage: { status: string; totalTokens: number; requestCount: number } }> };
      assert.deepEqual(sessionUsage.conversations.find(row => row.id === firstConfirmation.conversationId)?.usage, {
        status: "known", requestCount: 1, knownRequestCount: 1, unknownRequestCount: 0, inputTokens: 32, outputTokens: 12, totalTokens: 44,
      });
      assert.ok(firstSuccessAudit.completedAt);
      assert.ok(firstSuccessAudit.completedAt < analyticsWindowEnd, "audit completion is inside the queried end boundary");
      assert.ok(firstSuccessAudit.completedAt >= new Date(analyticsWindowEnd.getTime() - 30 * 24 * 60 * 60 * 1_000),
        "audit completion is inside the 30-day analytics window");
      const analyticsAfterFirstDispatch = await readSystemOverviewAnalytics(db, analyticsWindowEnd);
      assert.equal(
        totalAnalyticsValue(analyticsAfterFirstDispatch, "platformTokens")
          - totalAnalyticsValue(analyticsBeforeFirstDispatch, "platformTokens"),
        44,
        "the successful unified-question audit contributes its real known provider usage to platform analytics",
      );
      assert.equal(
        totalAnalyticsValue(analyticsAfterFirstDispatch, "unknownCalls")
          - totalAnalyticsValue(analyticsBeforeFirstDispatch, "unknownCalls"),
        0,
        "a known successful response does not enter unknown-call analytics",
      );
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: firstConfirmation.confirmationId },
      }), 1, "duplicate execute creates one reservation");
      const firstReservation = await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: firstConfirmation.confirmationId },
      });
      assert.equal(firstReservation.status, "settled");
      assert.equal(firstReservation.reservedTokens, firstConfirmation.billing.estimatedChargedTokens);
      const firstLedger = await db.platformTokenLedgerEntry.findMany({
        where: { reservationId: firstReservation.id }, orderBy: { entryKind: "asc" },
        select: { entryKind: true, amount: true, usageTokens: true },
      });
      assert.deepEqual(firstLedger.map((entry) => entry.entryKind).sort(), ["release", "reserve", "settle"]);
      assert.equal(firstLedger.find((entry) => entry.entryKind === "reserve")?.amount, -firstReservation.reservedTokens);
      assert.equal(firstLedger.find((entry) => entry.entryKind === "release")?.amount,
        firstReservation.reservedTokens - firstReservation.settledTokens!);
      assert.equal(firstLedger.find((entry) => entry.entryKind === "settle")?.usageTokens, firstReservation.rawSettledTokens);
      assert.equal(firstLedger.reduce((net, entry) => net + entry.amount, 0), -firstReservation.settledTokens!,
        "one dispatch charges its actual usage and returns the unused reservation");
      const firstConversationId = firstConfirmation.conversationId;
      let conversation = (await getUnifiedQuestionConversation(firstConversationId, owner, db)) as Conversation;
      assert.equal(conversation.conversation.turns.length, 1);
      const immutableFirstCitation = conversation.conversation.turns[0]?.citations;
      assert.ok(Array.isArray(immutableFirstCitation));
      assert.equal((immutableFirstCitation[0] as { content?: string }).content, personalSnapshotContent);

      await revisePersonalKnowledgeDocument(personalDocument.id, {
        expectedVersion: 1,
        content: personalRevisionOne,
      }, owner, db);
      conversation = (await getUnifiedQuestionConversation(firstConversationId, owner, db)) as Conversation;
      assert.deepEqual(conversation.conversation.turns[0]?.citations, immutableFirstCitation,
        "revising the current personal source never rewrites the old citation snapshot");

      const projectInput = {
        phase: "prepare" as const,
        conversationId: firstConversationId,
        expectedLastTurnId: conversation.conversation.lastTurnId,
        scope: "project" as const,
        projectId: firstProjectId,
        question: projectQuestion,
        clientKey: `uq-project-${randomUUID()}`,
      };
      const projectPrepared = await prepareUnifiedQuestion(projectInput, owner, db) as Prepared;
      const projectResult = await executeUnifiedQuestion({
        phase: "execute",
        conversationId: projectPrepared.confirmation.conversationId,
        expectedLastTurnId: projectInput.expectedLastTurnId,
        scope: "project",
        projectId: firstProjectId,
        question: projectQuestion,
        clientKey: projectInput.clientKey,
        confirmationId: projectPrepared.confirmation.confirmationId,
      }, owner, db) as Conversation;
      assert.equal(projectResult.conversation.turns.length, 2);
      assert.equal(projectResult.conversation.turns[0]?.scope, "personal");
      assert.equal(projectResult.conversation.turns[1]?.scope, "project");
      assert.equal(projectResult.conversation.turns[1]?.projectId, firstProjectId);
      assert.deepEqual(projectResult.conversation.turns[0]?.citations, immutableFirstCitation);
      assert.equal((projectResult.conversation.turns[1]?.citations as Array<{ projectId?: string }>)[0]?.projectId, firstProjectId);

      const headBeforeRace = projectResult.conversation.lastTurnId;
      const headWinnerInput = {
        phase: "prepare" as const, conversationId: firstConversationId, expectedLastTurnId: headBeforeRace,
        scope: "personal" as const, focusDocumentId: personalDocument.id, question: headQuestion,
        clientKey: `uq-head-winner-${randomUUID()}`,
      };
      const headStaleInput = {
        ...headWinnerInput,
        clientKey: `uq-head-stale-${randomUUID()}`,
      };
      const headWinner = (await prepareUnifiedQuestion(headWinnerInput, owner, db) as Prepared).confirmation;
      const headStale = (await prepareUnifiedQuestion(headStaleInput, owner, db) as Prepared).confirmation;
      const headWinnerResult = await executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId, expectedLastTurnId: headBeforeRace,
        scope: "personal", focusDocumentId: personalDocument.id, question: headQuestion,
        clientKey: headWinnerInput.clientKey, confirmationId: headWinner.confirmationId,
      }, owner, db) as Conversation;
      assert.equal(headWinnerResult.conversation.turns.length, 3);
      const dispatchesBeforeStaleHead = dispatches;
      await assert.rejects(() => executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId, expectedLastTurnId: headBeforeRace,
        scope: "personal", focusDocumentId: personalDocument.id, question: headQuestion,
        clientKey: headStaleInput.clientKey, confirmationId: headStale.confirmationId,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_CONFIRMATION_STALE");
      assert.equal(dispatches, dispatchesBeforeStaleHead, "a changed conversation head is rejected before provider dispatch");
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: headStale.confirmationId },
      }), 0);

      const beforeSourceChange = headWinnerResult.conversation.lastTurnId;
      const staleSourceInput = {
        phase: "prepare" as const, conversationId: firstConversationId, expectedLastTurnId: beforeSourceChange,
        scope: "personal" as const, focusDocumentId: personalDocument.id, question: staleSourceQuestion,
        clientKey: `uq-source-stale-${randomUUID()}`,
      };
      const staleSource = (await prepareUnifiedQuestion(staleSourceInput, owner, db) as Prepared).confirmation;
      await revisePersonalKnowledgeDocument(personalDocument.id, {
        expectedVersion: 2,
        content: personalRevisionTwo,
      }, owner, db);
      const dispatchesBeforeStaleSource = dispatches;
      await assert.rejects(() => executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId, expectedLastTurnId: beforeSourceChange,
        scope: "personal", focusDocumentId: personalDocument.id, question: staleSourceQuestion,
        clientKey: staleSourceInput.clientKey, confirmationId: staleSource.confirmationId,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_CONFIRMATION_STALE");
      assert.equal(dispatches, dispatchesBeforeStaleSource, "a changed source revision is rejected before provider dispatch");
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: staleSource.confirmationId },
      }), 0);

      const allInput = {
        phase: "prepare" as const, conversationId: firstConversationId,
        expectedLastTurnId: beforeSourceChange,
        scope: "all" as const, question: allQuestion, clientKey: `uq-all-${randomUUID()}`,
      };
      const allPrepared = (await prepareUnifiedQuestion(allInput, owner, db) as Prepared).confirmation;
      const allResult = await executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId, expectedLastTurnId: beforeSourceChange,
        scope: "all", question: allQuestion, clientKey: allInput.clientKey,
        confirmationId: allPrepared.confirmationId,
      }, owner, db) as Conversation;
      assert.equal(allResult.conversation.turns.length, 4);
      assert.equal(allResult.conversation.turns[3]?.scope, "all");
      const usageNow=new Date();
      const usageFilter=parseUserTokenUsageFilter(new URLSearchParams({kind:"unifiedQuestion",status:"succeeded",from:new Date(usageNow.getTime()-2*86400000).toISOString().slice(0,10),to:usageNow.toISOString().slice(0,10),pageSize:"50"}),usageNow);
      const beforeRevokedUsage=await getUserTokenUsagePage(owner,usageFilter,db);
      const mixedUsageAudit=await db.unifiedQuestionAudit.findFirstOrThrow({where:{ownerUserId:owner.id,confirmationId:allPrepared.confirmationId},select:{id:true,inputTokens:true,outputTokens:true}});
      assert.ok(beforeRevokedUsage.entries.some(entry=>entry.id===mixedUsageAudit.id));
      assert.equal(beforeRevokedUsage.summary.requestCount,beforeRevokedUsage.entries.length);
      const otherOwnerUsage=await getUserTokenUsagePage(admin,usageFilter,db);
      assert.equal(otherOwnerUsage.entries.length,0,"usage feed never crosses account ownership");
      assert.equal(otherOwnerUsage.summary.requestCount,0);
      for (const kind of ["all", "personalQuestion", "semantic"] as const) {
        const cancelledUsage = await getUserTokenUsagePage(owner, { ...usageFilter, kind, status: "cancelled" }, db);
        assert.equal(cancelledUsage.entries.length, 0, `${kind} accepts a cancelled filter without sending an invalid personal-ledger enum`);
        assert.equal(cancelledUsage.summary.requestCount, 0);
      }
      for(const entry of beforeRevokedUsage.entries){
        assert.ok(!("confirmationId" in entry));assert.ok(!("question" in entry));assert.ok(!("credentialSecretFingerprint" in entry));
      }
      const allCitations = allResult.conversation.turns[3]?.citations as Array<{ projectId?: string }>;
      assert.deepEqual(allCitations.map((citation) => citation.projectId), [firstProjectId],
        "the fake model cites only project A although evidence from both projects was sent");
      const allPersisted = await db.unifiedQuestionTurn.findUniqueOrThrow({
        where: { ownerUserId_id: { ownerUserId: owner.id, id: allResult.conversation.turns[3]!.id } },
        select: { projectIds: true },
      });
      assert.deepEqual(allPersisted.projectIds, [firstProjectId, secondProjectId].sort(),
        "history access retains every project actually sent, including uncited evidence");

      const pendingAfterProjectUseInput = {
        phase: "prepare" as const, conversationId: firstConversationId,
        expectedLastTurnId: allResult.conversation.lastTurnId,
        scope: "personal" as const, focusDocumentId: personalDocument.id,
        question: "青松迁移方案还有哪些验证记录", clientKey: `uq-revoke-pending-${randomUUID()}`,
      };
      const pendingAfterProjectUse = (await prepareUnifiedQuestion(pendingAfterProjectUseInput, owner, db) as Prepared).confirmation;
      await db.$transaction((tx) => grantProjectMembership(tx, {
        projectId: secondProjectId, workspaceId, userId: owner.id, role: "viewer", actorId: admin.id,
        reason: "unified_question_history_model_use_demotion_gate",
      }));
      const beforeDemotedHistory = dispatches;
      const visibleAsViewer = await getUnifiedQuestionConversation(firstConversationId, owner, db) as Conversation;
      assert.equal(visibleAsViewer.conversation.turns.length, 4, "view access still permits reading the complete retained history");
      await assert.rejects(() => executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId, expectedLastTurnId: allResult.conversation.lastTurnId,
        scope: "personal", focusDocumentId: personalDocument.id, question: pendingAfterProjectUseInput.question,
        clientKey: pendingAfterProjectUseInput.clientKey, confirmationId: pendingAfterProjectUse.confirmationId,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_SCOPE_REQUIRES_EDIT");
      await assert.rejects(() => prepareUnifiedQuestion({
        ...pendingAfterProjectUseInput, clientKey: `uq-demoted-history-${randomUUID()}`,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_SCOPE_REQUIRES_EDIT");
      assert.equal(dispatches, beforeDemotedHistory, "view-only history is never forwarded after changing to personal scope");
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: pendingAfterProjectUse.confirmationId },
      }), 0);
      await db.$transaction((tx) => grantProjectMembership(tx, {
        projectId: secondProjectId, workspaceId, userId: owner.id, role: "editor", actorId: admin.id,
        reason: "unified_question_history_model_use_restore_gate",
      }));
      await fixtureDb.project.update({ where: { id: secondProjectId }, data: { archivedAt: new Date() } });
      await assert.rejects(() => prepareUnifiedQuestion({
        ...pendingAfterProjectUseInput, clientKey: `uq-archived-history-${randomUUID()}`,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_SCOPE_REQUIRES_EDIT");
      assert.equal(dispatches, beforeDemotedHistory, "archived project history is not forwarded to a model");
      await fixtureDb.project.update({ where: { id: secondProjectId }, data: { archivedAt: null } });
      await prepareUnifiedQuestion({
        ...pendingAfterProjectUseInput, clientKey: `uq-restored-history-${randomUUID()}`,
      }, owner, db);
      await db.$transaction((tx) => revokeProjectMembership(tx, secondProjectId, owner.id, workspaceId, {
        actorId: admin.id, reason: "unified_question_uncited_project_revocation_gate",
      }));
      const afterRevokedUsage=await getUserTokenUsagePage(owner,usageFilter,db);
      assert.ok(!afterRevokedUsage.entries.some(entry=>entry.id===mixedUsageAudit.id),"mixed project usage is hidden when any scope loses access");
      assert.equal(afterRevokedUsage.summary.requestCount,beforeRevokedUsage.summary.requestCount-1);
      assert.equal(afterRevokedUsage.summary.totalTokens,beforeRevokedUsage.summary.totalTokens!-mixedUsageAudit.inputTokens-mixedUsageAudit.outputTokens);
      assert.equal(afterRevokedUsage.summary.requestCount,afterRevokedUsage.entries.length,"page and summary use identical access predicates");
      assert.ok(afterRevokedUsage.entries.some(entry=>entry.scope==="personal"),"personal usage remains visible");
      assert.ok(afterRevokedUsage.entries.some(entry=>entry.project?.id===firstProjectId),"the remaining authorized project usage stays visible");
      const dispatchesBeforeRevokedHistory = dispatches;
      await assert.rejects(() => executeUnifiedQuestion({
        phase: "execute", conversationId: firstConversationId,
        expectedLastTurnId: allResult.conversation.lastTurnId,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: pendingAfterProjectUseInput.question, clientKey: pendingAfterProjectUseInput.clientKey,
        confirmationId: pendingAfterProjectUse.confirmationId,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
      assert.equal(dispatches, dispatchesBeforeRevokedHistory, "revoked prior-source project blocks continuation before dispatch");
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: pendingAfterProjectUse.confirmationId },
      }), 0);
      const hiddenList = await listUnifiedQuestionConversations({}, owner, db) as {
        conversations: Array<{ id: string }>;
        pagination: { total: number };
      };
      const hiddenSearch = await listUnifiedQuestionConversations({ search: "紫藤风险评审" }, owner, db) as {
        conversations: Array<{ id: string }>;
        pagination: { total: number };
      };
      assert.deepEqual(hiddenList.conversations, []);
      assert.equal(hiddenList.pagination.total, 0);
      assert.deepEqual(hiddenSearch.conversations, []);
      assert.equal(hiddenSearch.pagination.total, 0);
      await assert.rejects(() => getUnifiedQuestionConversation(firstConversationId, owner, db), (error: unknown) =>
        error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
      await assert.rejects(() => prepareUnifiedQuestion({
        phase: "prepare", conversationId: firstConversationId,
        expectedLastTurnId: allResult.conversation.lastTurnId,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: "撤权后的历史不得继续", clientKey: `uq-revoked-continue-${randomUUID()}`,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");

      providerOutcome = "unknown";
      const analyticsBeforeUnknownDispatch = await readSystemOverviewAnalytics(db, analyticsWindowEnd);
      const unknownClientKey = `uq-unknown-${randomUUID()}`;
      const unknownPrepared = (await prepareUnifiedQuestion({
        phase: "prepare", expectedLastTurnId: null,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: unknownQuestion, clientKey: unknownClientKey,
      }, owner, db) as Prepared).confirmation;
      const preissuedClientKey = `uq-unknown-preissued-${randomUUID()}`;
      const preissuedPrepared = (await prepareUnifiedQuestion({
        phase: "prepare", conversationId: unknownPrepared.conversationId, expectedLastTurnId: null,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: unknownQuestion, clientKey: preissuedClientKey,
      }, owner, db) as Prepared).confirmation;
      const unknownExecute = {
        phase: "execute" as const,
        conversationId: unknownPrepared.conversationId,
        expectedLastTurnId: null,
        scope: "personal" as const,
        focusDocumentId: personalDocument.id,
        question: unknownQuestion,
        clientKey: unknownClientKey,
        confirmationId: unknownPrepared.confirmationId,
      };
      const preissuedExecute = {
        phase: "execute" as const,
        conversationId: preissuedPrepared.conversationId,
        expectedLastTurnId: null,
        scope: "personal" as const,
        focusDocumentId: personalDocument.id,
        question: unknownQuestion,
        clientKey: preissuedClientKey,
        confirmationId: preissuedPrepared.confirmationId,
      };
      await assert.rejects(() => executeUnifiedQuestion(unknownExecute, owner, db), (error: unknown) =>
        error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_PROVIDER_UNCERTAIN");
      const dispatchesAfterUnknown = dispatches;
      const unknownReservation = await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: unknownPrepared.confirmationId },
      });
      const unknownAudit = await db.unifiedQuestionAudit.findFirstOrThrow({
        where: { ownerUserId: owner.id, confirmationId: unknownPrepared.confirmationId },
        select: { status: true, safeErrorCode: true },
      });
      assert.equal(unknownReservation.status, "held");
      assert.equal(unknownReservation.reconciliationRequired, true);
      assert.equal(unknownAudit.status, "unknown");
      const auditBeforePresentation = await db.unifiedQuestionAudit.findUniqueOrThrow({
        where: { ownerUserId_confirmationId: { ownerUserId: owner.id, confirmationId: unknownPrepared.confirmationId } },
      });
      const reservationBeforePresentation = await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: unknownPrepared.confirmationId },
      });
      const dispatchesBeforePresentation = dispatches;
      const trashed = await updateUnifiedQuestionPresentation(unknownPrepared.conversationId,
        { expectedRevision: 99, deleted: true }, owner, db);
      assert.equal(trashed.presentation.deleted, true, "an audited zero-turn failure can move to trash");
      assert.equal(trashed.presentation.presentationRevision, 1);
      const trashList = await listUnifiedQuestionConversations({ view: "deleted" }, owner, db) as { conversations: Array<{ id: string }> };
      assert.ok(trashList.conversations.some(row => row.id === unknownPrepared.conversationId));
      const repeatedTrash = await updateUnifiedQuestionPresentation(unknownPrepared.conversationId,
        { expectedRevision: 0, deleted: true }, owner, db);
      assert.equal(repeatedTrash.presentation.presentationRevision, 1, "stale repeated deletion does not append a revision");
      await assert.rejects(() => updateUnifiedQuestionPresentation(unknownPrepared.conversationId,
        { expectedRevision: 0, deleted: false }, owner, db),
      (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_CONFLICT");
      const foreignActor = { id: randomUUID(), role: "user" as const, accountAccessVersion: 1 };
      await db.appUser.create({ data: { id: foreignActor.id, username: `uq_foreign_${suffix}`, role: "user" } });
      await assert.rejects(() => updateUnifiedQuestionPresentation(unknownPrepared.conversationId,
        { expectedRevision: 1, deleted: false }, foreignActor, db),
      (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_HISTORY_UNAVAILABLE");
      const restored = await updateUnifiedQuestionPresentation(unknownPrepared.conversationId,
        { expectedRevision: 1, deleted: false }, owner, db);
      assert.equal(restored.presentation.deleted, false);
      assert.equal(restored.presentation.presentationRevision, 2);
      const auditAfterPresentation = await db.unifiedQuestionAudit.findUniqueOrThrow({
        where: { ownerUserId_confirmationId: { ownerUserId: owner.id, confirmationId: unknownPrepared.confirmationId } },
      });
      const reservationAfterPresentation = await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: unknownPrepared.confirmationId },
      });
      assert.deepEqual(auditAfterPresentation, auditBeforePresentation, "trash and restore never modify the original provider audit");
      assert.deepEqual(reservationAfterPresentation, reservationBeforePresentation, "trash and restore never settle or release the held reservation");

      const draftOnly = (await prepareUnifiedQuestion({
        phase: "prepare", expectedLastTurnId: null, scope: "personal", focusDocumentId: personalDocument.id,
        question: unknownQuestion, clientKey: `uq-presentation-draft-${randomUUID()}`,
      }, owner, db) as Prepared).confirmation;
      const draftTrash = await updateUnifiedQuestionPresentation(draftOnly.conversationId,
        { expectedRevision: 0, deleted: true }, owner, db);
      assert.equal(draftTrash.presentation.deleted, true, "an owned pure draft can be trashed");
      assert.equal(draftTrash.presentation.presentationRevision, 1);
      const deletedDraft = await getUnifiedQuestionConversation(draftOnly.conversationId, owner, db) as {
        conversation: { deleted: boolean; turns: unknown[]; currentRequestId: string | null; currentRequestStatus: string | null };
      };
      assert.equal(deletedDraft.conversation.deleted, true, "the owned trashed session remains openable from the trash view");
      assert.deepEqual(deletedDraft.conversation.turns, [], "an issued draft exposes no generated content");
      assert.equal(deletedDraft.conversation.currentRequestId, null);
      assert.equal(deletedDraft.conversation.currentRequestStatus, null);
      const deletedDraftList = await listUnifiedQuestionConversations({ view: "deleted" }, owner, db) as { conversations: Array<{ id: string }> };
      assert.ok(deletedDraftList.conversations.some(row => row.id === draftOnly.conversationId), "trash view includes pure deleted drafts");
      const restoredDraft = await updateUnifiedQuestionPresentation(draftOnly.conversationId,
        { expectedRevision: 1, deleted: false }, owner, db);
      assert.equal(restoredDraft.presentation.deleted, false, "an owned pure draft can be restored without exposing its content");
      assert.equal(restoredDraft.presentation.presentationRevision, 2);
      const activeDraftList = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string }> };
      assert.ok(!activeDraftList.conversations.some(row => row.id === draftOnly.conversationId), "restoring a pure draft does not expose it as generated history");

      const rawDraftOnly = (await prepareUnifiedQuestion({
        phase: "prepare", expectedLastTurnId: null, scope: "personal", focusDocumentId: personalDocument.id,
        question: unknownQuestion, clientKey: `uq-presentation-raw-draft-${randomUUID()}`,
      }, owner, db) as Prepared).confirmation;
      const draftRevision = { ownerUserId: owner.id, conversationId: rawDraftOnly.conversationId,
        revision: 1, title: null, pinned: false, archived: false, deleted: true };
      await assert.rejects(() => db.unifiedQuestionPresentationRevision.create({ data: draftRevision }),
        "the database guard still rejects direct display writes without service context");
      await assert.rejects(() => db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        return tx.unifiedQuestionPresentationRevision.create({ data: { ...draftRevision, title: "删除时不得附带重命名" } });
      }), "the database guard does not let a combined metadata write use the deletion-only exception");
      const rawDraftTrash = await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        return tx.unifiedQuestionPresentationRevision.create({ data: draftRevision });
      });
      assert.equal(rawDraftTrash.deleted, true, "the service-context guard permits only the metadata-identical trash transition for an empty draft");
      const rawDraftRestore = await updateUnifiedQuestionPresentation(rawDraftOnly.conversationId,
        { expectedRevision: 1, deleted: false }, owner, db);
      assert.equal(rawDraftRestore.presentation.presentationRevision, 2, "service restoration of a raw-guarded pure draft works");
      const nextRawRevision = { ownerUserId: owner.id, conversationId: unknownPrepared.conversationId,
        revision: 4, title: null, pinned: false, deleted: false };
      await assert.rejects(() => db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        return tx.unifiedQuestionPresentationRevision.create({ data: nextRawRevision });
      }), "the database guard still requires the next sequential revision");
      const mismatchedOwnerRevision = { ...nextRawRevision, ownerUserId: admin.id, revision: 1 };
      await assert.rejects(() => db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        return tx.unifiedQuestionPresentationRevision.create({ data: mismatchedOwnerRevision });
      }), "the database guard rejects a conversation that is not owned by the revision owner");
      await assert.rejects(() => db.$executeRaw`UPDATE "UnifiedQuestionPresentationRevision" SET "pinned" = true
        WHERE "ownerUserId" = ${owner.id}::uuid AND "conversationId" = ${unknownPrepared.conversationId}::uuid AND "revision" = 2`,
      "the database guard keeps presentation revisions immutable");
      await assert.rejects(() => db.$executeRaw`DELETE FROM "UnifiedQuestionPresentationRevision"
        WHERE "ownerUserId" = ${owner.id}::uuid AND "conversationId" = ${unknownPrepared.conversationId}::uuid AND "revision" = 2`,
      "the database guard prevents revision deletion");
      const finalPresentation = await db.unifiedQuestionPresentationRevision.findFirstOrThrow({
        where: { ownerUserId: owner.id, conversationId: unknownPrepared.conversationId }, orderBy: { revision: "desc" },
      });
      assert.equal(finalPresentation.revision, 2, "rejected raw writes leave the presentation revision unchanged");
      assert.equal(dispatches, dispatchesBeforePresentation, "trash, restore and draft eligibility checks never dispatch model requests");
      const analyticsAfterUnknownDispatch = await readSystemOverviewAnalytics(db, analyticsWindowEnd);
      assert.equal(
        totalAnalyticsValue(analyticsAfterUnknownDispatch, "unknownCalls")
          - totalAnalyticsValue(analyticsBeforeUnknownDispatch, "unknownCalls"),
        1,
        "one dispatched unknown outcome contributes one unknown call to platform analytics",
      );
      const reservationsBeforeFenceChecks = await db.platformTokenReservation.count({ where: { userId: owner.id } });
      await assert.rejects(() => executeUnifiedQuestion(preissuedExecute, owner, db), (error: unknown) =>
        error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_OUTCOME_UNRESOLVED");
      await assert.rejects(() => prepareUnifiedQuestion({
        phase: "prepare", conversationId: unknownPrepared.conversationId, expectedLastTurnId: null,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: "同一会话新的clientKey不得绕过未决结果", clientKey: `uq-unknown-fresh-${randomUUID()}`,
      }, owner, db), (error: unknown) => error instanceof UnifiedQuestionError
        && error.code === "UNIFIED_QUESTION_OUTCOME_UNRESOLVED");
      await assert.rejects(() => executeUnifiedQuestion(unknownExecute, owner, db), (error: unknown) =>
        error instanceof UnifiedQuestionError && error.code === "UNIFIED_QUESTION_CONFIRMATION_CONSUMED");
      assert.equal(dispatches, dispatchesAfterUnknown, "unknown provider outcome is never automatically retried");
      assert.equal(await db.platformTokenReservation.count({ where: { userId: owner.id } }), reservationsBeforeFenceChecks,
        "blocked same-head requests create no additional reservations");
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: preissuedPrepared.confirmationId },
      }), 0);
      assert.equal(await db.platformTokenReservation.count({
        where: { userId: owner.id, unifiedQuestionConfirmationId: unknownPrepared.confirmationId },
      }), 1);
      const finalClientKey = `uq-after-unknown-new-${randomUUID()}`;
      const newConversation = (await prepareUnifiedQuestion({
        phase: "prepare", expectedLastTurnId: null,
        scope: "personal", focusDocumentId: personalDocument.id,
        question: unknownQuestion, clientKey: finalClientKey,
      }, owner, db) as Prepared).confirmation;
      assert.notEqual(newConversation.conversationId, unknownPrepared.conversationId);
      assert.equal(newConversation.expectedLastTurnId, null);
      assert.equal(dispatches, dispatchesAfterUnknown, "preparing a new conversation does not dispatch");
      // A failed project request has no successful Turn. Its usage must still
      // obey its own scope permissions, without hiding unrelated personal Q&A.
      providerOutcome = "success";
      const personalSuccess = await executeUnifiedQuestion({ phase: "execute", conversationId: newConversation.conversationId,
        expectedLastTurnId: null, scope: "personal", focusDocumentId: personalDocument.id, question: unknownQuestion,
        clientKey: finalClientKey, confirmationId: newConversation.confirmationId,
      }, owner, db) as Conversation;
      // Admission commits an audit before token reservation. A concurrent read
      // must retain that in-flight uncertainty; a terminal unreserved failure is
      // a proven non-dispatch and does not add a model call to the total.
      const unreservedPrepared = (await prepareUnifiedQuestion({ phase: "prepare", conversationId: newConversation.conversationId,
        expectedLastTurnId: personalSuccess.conversation.lastTurnId, scope: "project", projectId: firstProjectId,
        question: projectQuestion, clientKey: `uq-unreserved-${randomUUID()}` }, owner, db) as Prepared).confirmation;
      const proof = await db.unifiedQuestionConfirmation.findUniqueOrThrow({ where: { id: unreservedPrepared.confirmationId } });
      const pendingAuditId = randomUUID();
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        await tx.unifiedQuestionConfirmation.update({ where: { id: proof.id }, data: { status: "consumed", consumedAt: new Date() } });
        await tx.unifiedQuestionAudit.create({ data: { id: pendingAuditId, ownerUserId: owner.id, confirmationId: proof.id,
          questionHash: proof.questionHash, historyFingerprint: proof.historyFingerprint, evidenceManifest: proof.evidenceManifest!,
          scopeProjectIds: proof.scopeProjectIds, providerConnectionId: proof.providerConnectionId, providerConfigurationVersion: proof.providerConfigurationVersion,
          modelId: proof.modelId, credentialSecretFingerprint: proof.credentialSecretFingerprint, actorAccountAccessVersion: proof.actorAccountAccessVersion,
          routeFenceFingerprint: proof.routeFenceFingerprint, status: "running" } });
      });
      const duringAdmission = await getUnifiedQuestionConversation(newConversation.conversationId, owner, db) as { conversation: { usage: { status: string; requestCount: number } } };
      assert.equal(duringAdmission.conversation.usage.status, "partial");
      assert.equal(duringAdmission.conversation.usage.requestCount, 2);
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        await tx.unifiedQuestionAudit.update({ where: { id: pendingAuditId }, data: { status: "failed", safeErrorCode: "AI_PLATFORM_QUOTA_EXHAUSTED", completedAt: new Date() } });
      });
      const noDispatch = await getUnifiedQuestionConversation(newConversation.conversationId, owner, db) as { conversation: { usage: { status: string; requestCount: number; totalTokens: number } } };
      assert.equal(noDispatch.conversation.usage.status, "known");
      assert.equal(noDispatch.conversation.usage.requestCount, 1);
      assert.equal(noDispatch.conversation.usage.totalTokens, 44);
      const originalFirstMembership = await db.projectMembership.findFirstOrThrow({ where: { projectId: firstProjectId, userId: owner.id } });
      await db.$transaction(tx => revokeProjectMembership(tx, firstProjectId, owner.id, workspaceId, { actorId: admin.id, reason: "unreserved_attempt_scope_gate" }));
      const revokedUnreserved = await getUnifiedQuestionConversation(newConversation.conversationId, owner, db) as { conversation: { usage: { status: string; totalTokens: number } } };
      assert.equal(revokedUnreserved.conversation.usage.status, "known", "a proven non-dispatch cannot restrict an unrelated personal total");
      assert.equal(revokedUnreserved.conversation.usage.totalTokens, 44);
      await db.$transaction(tx => grantProjectMembership(tx, { projectId: firstProjectId, workspaceId, userId: owner.id,
        role: originalFirstMembership.role, actorId: admin.id, reason: "unreserved_attempt_scope_restore_gate" }));
      const allPersonalKey = `uq-all-personal-only-${randomUUID()}`;
      const allPersonalInput = { phase: "prepare" as const, conversationId: newConversation.conversationId,
        expectedLastTurnId: personalSuccess.conversation.lastTurnId, scope: "all" as const, question: unknownQuestion, clientKey: allPersonalKey };
      const allPersonalPrepared = (await prepareUnifiedQuestion(allPersonalInput, owner, db) as Prepared).confirmation;
      assert.ok(allPersonalPrepared.sources.every(source => source.scope === "personal"));
      const allPersonalSuccess = await executeUnifiedQuestion({ ...allPersonalInput, phase: "execute", confirmationId: allPersonalPrepared.confirmationId }, owner, db) as Conversation;
      const failedProjectClientKey = `uq-failed-project-${randomUUID()}`;
      const failedInput = { phase: "prepare" as const, conversationId: newConversation.conversationId,
        expectedLastTurnId: allPersonalSuccess.conversation.lastTurnId, scope: "project" as const, projectId: firstProjectId,
        question: projectQuestion, clientKey: failedProjectClientKey };
      const failedPrepared = (await prepareUnifiedQuestion(failedInput, owner, db) as Prepared).confirmation;
      providerOutcome = "unknown";
      await assert.rejects(() => executeUnifiedQuestion({ ...failedInput, phase: "execute", confirmationId: failedPrepared.confirmationId }, owner, db),
        (error: unknown) => unifiedCode(error) === "UNIFIED_QUESTION_PROVIDER_UNCERTAIN");
      const partial = await getUnifiedQuestionConversation(newConversation.conversationId, owner, db) as { conversation: { usage: { status: string; totalTokens: number | null; requestCount: number } } };
      assert.equal(partial.conversation.usage.status, "partial");
      assert.equal(partial.conversation.usage.totalTokens, 88);
      assert.equal(partial.conversation.usage.requestCount, 3);
      await db.$transaction(tx => revokeProjectMembership(tx, firstProjectId, owner.id, workspaceId, {
        actorId: admin.id, reason: "failed_attempt_usage_scope_revocation_gate",
      }));
      const redacted = await getUnifiedQuestionConversation(newConversation.conversationId, owner, db) as { conversation: { turns: Array<{ usage: { status: string; totalTokens: number | null } }>; usage: { status: string; totalTokens: number | null; requestCount: number } } };
      assert.equal(redacted.conversation.turns.length, 2);
      assert.equal(redacted.conversation.turns[0]?.usage.totalTokens, 44, "personal round usage remains accessible");
      assert.equal(redacted.conversation.turns[1]?.usage.status, "unknown", "broad-scope audit is protected even when all selected sources were personal");
      assert.equal(redacted.conversation.turns[1]?.usage.totalTokens, null);
      assert.equal(redacted.conversation.usage.status, "unknown");
      assert.equal(redacted.conversation.usage.totalTokens, null);
      assert.equal(redacted.conversation.usage.requestCount, 0, "hidden request counts are not returned");
      const redactedList = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string; usage: unknown }> };
      assert.deepEqual(redactedList.conversations.find(row => row.id === newConversation.conversationId)?.usage, redacted.conversation.usage);
      for (const outcome of ["invalidCitation", "invalidModelOutput", "streamEof"] as const) {
        providerOutcome = outcome;
        const streamInput = { ...firstInput, clientKey: `uq-stream-${randomUUID()}` };
        const confirmation = (await prepareUnifiedQuestion(streamInput, owner, db) as Prepared).confirmation;
        const previews: string[] = [];
        await assert.rejects(executeUnifiedQuestion({ ...streamInput, phase: "execute", conversationId: confirmation.conversationId,
          confirmationId: confirmation.confirmationId }, owner, db, text => previews.push(text)),
        (error: unknown) => unifiedCode(error) === (outcome === "invalidCitation" ? "UNIFIED_QUESTION_INVALID_CITATION"
          : outcome === "invalidModelOutput" ? "UNIFIED_QUESTION_INVALID_MODEL_OUTPUT" : "UNIFIED_QUESTION_PROVIDER_UNCERTAIN"));
        assert.equal(previews[0], "统一问答");
        assert.equal(await db.unifiedQuestionTurn.count({ where: { conversationId: confirmation.conversationId } }), 0, "partial output is never a saved turn");
        const audit = await db.unifiedQuestionAudit.findFirstOrThrow({ where: { confirmationId: confirmation.confirmationId } });
        assert.equal(audit.status, outcome === "streamEof" ? "unknown" : "failed");
        assert.equal(audit.safeErrorCode, outcome === "invalidCitation" ? "UNIFIED_QUESTION_INVALID_CITATION"
          : outcome === "invalidModelOutput" ? "UNIFIED_QUESTION_INVALID_MODEL_OUTPUT"
            : outcome === "streamEof" ? "UNIFIED_QUESTION_OUTCOME_UNRESOLVED" : null);
        assert.equal(audit.usageKnown, outcome !== "streamEof");
        const reservation = await db.platformTokenReservation.findFirstOrThrow({ where: { callKey: `unified-question:${confirmation.confirmationId}` } });
        assert.equal(reservation.status, outcome === "streamEof" ? "held" : "settled");
        if (outcome === "invalidCitation") {
          const failedAuditBeforeTrash = await db.unifiedQuestionAudit.findUniqueOrThrow({ where: { id: audit.id } });
          const failedReservationBeforeTrash = reservation;
          const failedTrash = await updateUnifiedQuestionPresentation(confirmation.conversationId,
            { expectedRevision: 99, deleted: true }, owner, db);
          assert.equal(failedTrash.presentation.deleted, true, "a terminal failed zero-turn request can be trashed despite a stale revision");
          assert.equal(failedTrash.presentation.presentationRevision, 1);
          const repeatedFailedTrash = await updateUnifiedQuestionPresentation(confirmation.conversationId,
            { expectedRevision: 0, deleted: true }, owner, db);
          assert.equal(repeatedFailedTrash.presentation.presentationRevision, 1);
          const failedRestore = await updateUnifiedQuestionPresentation(confirmation.conversationId,
            { expectedRevision: 1, deleted: false }, owner, db);
          assert.equal(failedRestore.presentation.deleted, false);
          assert.deepEqual(await db.unifiedQuestionAudit.findUniqueOrThrow({ where: { id: audit.id } }), failedAuditBeforeTrash);
          assert.deepEqual(await db.platformTokenReservation.findFirstOrThrow({ where: { id: reservation.id } }), failedReservationBeforeTrash);
        }
      }
      providerOutcome = "intermediateUsage";
      const unmeteredInput = { ...firstInput, clientKey: `uq-stream-usage-${randomUUID()}` };
      const unmetered = (await prepareUnifiedQuestion(unmeteredInput, owner, db) as Prepared).confirmation;
      await executeUnifiedQuestion({ ...unmeteredInput, phase: "execute", conversationId: unmetered.conversationId,
        confirmationId: unmetered.confirmationId }, owner, db, () => {});
      const unmeteredAudit = await db.unifiedQuestionAudit.findFirstOrThrow({ where: { confirmationId: unmetered.confirmationId } });
      assert.equal(unmeteredAudit.status, "succeeded", "complete valid text may be stored even when usage is unknown");
      assert.equal(unmeteredAudit.usageKnown, false, "intermediate counters are not a final provider bill");
      const heldUsage = await db.platformTokenReservation.findFirstOrThrow({ where: { callKey: `unified-question:${unmetered.confirmationId}` } });
      assert.equal(heldUsage.status, "held", "unknown final usage stays pending reconciliation instead of charging intermediate counts");

      // Real request-state lifecycle with an abortable, paused provider stream.
      const successfulProvider = globalThis.fetch;
      type RequestState = { request: { id: string; conversationId: string; status: string; question: string; answer: string; errorCode: string | null; canResume: boolean }; conversation?: Conversation["conversation"] };
      const readRequest = async (id: string) => await getUnifiedQuestionRequest(id, owner, db) as RequestState;
      async function stoppedRequest() {
        const input = { ...firstInput, clientKey: `uq-stop-${randomUUID()}` };
        const prepared = (await prepareUnifiedQuestion(input, owner, db) as Prepared).confirmation;
        let received!: () => void;
        const firstDelta = new Promise<void>(resolve => { received = resolve; });
        let aborted = false;
        globalThis.fetch = async (_input, init) => {
          dispatches++;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"answer":"这是可恢复的部分答案' }, finish_reason: null }] })}\n\n`));
              init?.signal?.addEventListener("abort", () => { aborted = true; controller.error(new DOMException("stopped", "AbortError")); }, { once: true });
            },
          }), { headers: { "content-type": "text/event-stream" } });
        };
        const execution = executeUnifiedQuestion({ ...input, phase: "execute", conversationId: prepared.conversationId, confirmationId: prepared.confirmationId }, owner, db, () => received())
          .then(value => ({ value, error: null }), error => ({ value: null, error }));
        await Promise.race([firstDelta, execution.then(outcome => { throw outcome.error ?? new Error("PAUSED_PROVIDER_COMPLETED_EARLY"); })]);
        const running = await readRequest(prepared.confirmationId);
        assert.equal(running.request.status, "running");
        assert.match(running.request.answer, /可恢复的部分/u);
        const inFlightList = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string; currentRequestId?: string }> };
        assert.equal(inFlightList.conversations.find(item => item.id === prepared.conversationId)?.currentRequestId, prepared.confirmationId, "first unfinished request is visible in history");
        await assert.rejects(() => getUnifiedQuestionRequest(prepared.confirmationId, admin, db));
        await assert.rejects(() => stopUnifiedQuestionRequest(prepared.confirmationId, admin, db));
        await stopUnifiedQuestionRequest(prepared.confirmationId, owner, db);
        await stopUnifiedQuestionRequest(prepared.confirmationId, owner, db);
        const outcome = await execution;
        assert.equal(unifiedCode(outcome.error), "UNIFIED_QUESTION_STOPPED");
        assert.equal(aborted, true, "stop aborts the real provider transport signal");
        const stopped = await readRequest(prepared.confirmationId);
        assert.equal(stopped.request.status, "stopped");
        assert.equal(stopped.request.canResume, true);
        assert.match(stopped.request.answer, /可恢复的部分/u);
        assert.equal(await db.unifiedQuestionTurn.count({ where: { conversationId: prepared.conversationId } }), 0);
        const audit = await db.unifiedQuestionAudit.findFirstOrThrow({ where: { confirmationId: prepared.confirmationId } });
        assert.equal(audit.status, "failed"); assert.equal(audit.usageKnown, false);
        assert.equal((await db.platformTokenReservation.findFirstOrThrow({ where: { unifiedQuestionConfirmationId: prepared.confirmationId } })).status, "held");
        assert.equal(await db.unifiedQuestionAudit.count({ where: { ownerUserId: owner.id, status: "running" } }), 0);
        globalThis.fetch = successfulProvider;
        return { input, prepared, stopped };
      }
      providerOutcome = "success";
      const earlyStopInput = { ...firstInput, clientKey: `uq-admitted-stop-${randomUUID()}` };
      const earlyStop = (await prepareUnifiedQuestion(earlyStopInput, owner, db) as Prepared).confirmation;
      const dispatchesBeforeEarlyStop = dispatches;
      await assert.rejects(() => executeUnifiedQuestion({ ...earlyStopInput, phase: "execute", conversationId: earlyStop.conversationId, confirmationId: earlyStop.confirmationId }, owner, db, undefined, async () => {
        assert.equal((await readRequest(earlyStop.confirmationId)).request.status, "running", "the started event follows durable admission");
        await stopUnifiedQuestionRequest(earlyStop.confirmationId, owner, db);
      }), error => unifiedCode(error) === "UNIFIED_QUESTION_STOPPED");
      assert.equal(dispatches, dispatchesBeforeEarlyStop, "a stop immediately after admission prevents provider dispatch");
      assert.equal((await readRequest(earlyStop.confirmationId)).request.status, "stopped");
      assert.equal((await db.platformTokenReservation.findFirstOrThrow({ where: { unifiedQuestionConfirmationId: earlyStop.confirmationId } })).status, "released");
      const paused = await stoppedRequest();
      let resumeInput = { ...paused.input, conversationId: paused.prepared.conversationId, resumeFromConfirmationId: paused.prepared.confirmationId, clientKey: `uq-resume-${randomUUID()}` };
      let resumed = (await prepareUnifiedQuestion(resumeInput, owner, db) as Prepared).confirmation;
      assert.notEqual(resumed.confirmationId, paused.prepared.confirmationId);
      assert.equal(resumed.resumeFromConfirmationId, paused.prepared.confirmationId);
      assert.ok(resumed.resumeAnswer?.startsWith(paused.stopped.request.answer));
      assert.equal((await prepareUnifiedQuestion(resumeInput, owner, db) as Prepared).confirmation.confirmationId, resumed.confirmationId);
      const supersededInput = resumeInput, superseded = resumed;
      resumeInput = { ...resumeInput, clientKey: `uq-reprepared-resume-${randomUUID()}` };
      resumed = (await prepareUnifiedQuestion(resumeInput, owner, db) as Prepared).confirmation;
      assert.notEqual(resumed.confirmationId, superseded.confirmationId, "a new explicit preparation supersedes an unused continuation");
      await assert.rejects(() => executeUnifiedQuestion({ ...supersededInput, phase: "execute", confirmationId: superseded.confirmationId }, owner, db));
      globalThis.fetch = async () => { dispatches++; return Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }); };
      await assert.rejects(() => executeUnifiedQuestion({ ...resumeInput, phase: "execute", confirmationId: resumed.confirmationId }, owner, db), error => unifiedCode(error) === "AI_PROVIDER_QUOTA_EXHAUSTED");
      const rejectedContinuation = await readRequest(resumed.confirmationId);
      assert.equal(rejectedContinuation.request.status, "failed");
      assert.equal(rejectedContinuation.request.canResume, true, "quota rejection must retain the inherited partial answer for explicit continuation after replenishment");
      assert.ok(rejectedContinuation.request.answer.startsWith(paused.stopped.request.answer));
      resumeInput = { ...resumeInput, resumeFromConfirmationId: resumed.confirmationId, clientKey: `uq-resume-after-quota-${randomUUID()}` };
      resumed = (await prepareUnifiedQuestion(resumeInput, owner, db) as Prepared).confirmation;
      globalThis.fetch = successfulProvider;
      const resumedResult = await executeUnifiedQuestion({ ...resumeInput, phase: "execute", confirmationId: resumed.confirmationId }, owner, db) as Conversation;
      assert.equal(resumedResult.conversation.turns.length, 1);
      assert.equal(resumedResult.conversation.turns[0]?.question, paused.input.question);
      assert.ok(resumedResult.conversation.turns[0]?.answer.startsWith(resumed.resumeAnswer!));
      assert.equal((await readRequest(resumed.confirmationId)).request.status, "succeeded");
      await assert.rejects(() => prepareUnifiedQuestion({ ...resumeInput, clientKey: `uq-consumed-parent-${randomUUID()}` }, owner, db), "a consumed continuation cannot be replayed from its old parent/head");
      assert.equal(((await stopUnifiedQuestionRequest(resumed.confirmationId, owner, db)) as RequestState).request.status, "succeeded", "late stop cannot replace success");
      await assert.rejects(() => executeUnifiedQuestion({ ...resumeInput, phase: "execute", confirmationId: resumed.confirmationId }, owner, db));
      assert.equal((await readRequest(unknownPrepared.confirmationId)).request.status, "unknown");
      await assert.rejects(() => getUnifiedQuestionRequest(failedPrepared.confirmationId, owner, db), "revoked request sources cannot be exposed through recovery");

      const drifted = await stoppedRequest();
      await revisePersonalKnowledgeDocument(personalDocument.id, { expectedVersion: 3, content: `${personalRevisionTwo} 新增恢复后的证据要求。` }, owner, db);
      assert.equal((await readRequest(resumed.confirmationId)).request.status, "succeeded", "completed answers retain their immutable historical citations after source edits");
      await assert.rejects(() => readRequest(firstConfirmation.confirmationId), "successful request recovery still respects revoked projects elsewhere in the conversation");
      await assert.rejects(() => prepareUnifiedQuestion({ ...drifted.input, conversationId: drifted.prepared.conversationId, resumeFromConfirmationId: drifted.prepared.confirmationId, clientKey: `uq-drifted-resume-${randomUUID()}` }, owner, db), "source changes invalidate a saved partial answer continuation");

      // A pre-migration process crash has a running audit but no progress row.
      const orphanInput = { ...firstInput, clientKey: `uq-orphan-${randomUUID()}` };
      const orphan = (await prepareUnifiedQuestion(orphanInput, owner, db) as Prepared).confirmation;
      const beforeExecutionList = await listUnifiedQuestionConversations({}, owner, db) as { conversations: Array<{ id: string }> };
      assert.ok(!beforeExecutionList.conversations.some(item => item.id === orphan.conversationId), "issued-only drafts are not history items");
      const orphanProof = await db.unifiedQuestionConfirmation.findUniqueOrThrow({ where: { id: orphan.confirmationId } });
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.unified_question_mutation_context', 'service-v1', true)`;
        await tx.unifiedQuestionConfirmation.update({ where: { id: orphanProof.id }, data: { status: "consumed", consumedAt: new Date() } });
        await tx.unifiedQuestionAudit.create({ data: { ownerUserId: owner.id, confirmationId: orphanProof.id,
          questionHash: orphanProof.questionHash, historyFingerprint: orphanProof.historyFingerprint, evidenceManifest: orphanProof.evidenceManifest!,
          scopeProjectIds: orphanProof.scopeProjectIds, providerConnectionId: orphanProof.providerConnectionId, providerConfigurationVersion: orphanProof.providerConfigurationVersion,
          modelId: orphanProof.modelId, credentialSecretFingerprint: orphanProof.credentialSecretFingerprint, actorAccountAccessVersion: orphanProof.actorAccountAccessVersion,
          routeFenceFingerprint: orphanProof.routeFenceFingerprint, status: "running", createdAt: new Date(Date.now() - 180_000) } });
      });
      await reservePlatformTokens({ userId: owner.id, unifiedQuestionConfirmationId: orphanProof.id, providerConnectionId: orphanProof.providerConnectionId,
        callKey: `unified-question:${orphanProof.id}`, operation: "generateWithContext", modelId: orphanProof.modelId, rawEstimatedTokens: 100,
        routeSnapshot: { source: "platform_default", routeId: orphanProof.routeId, routeVersion: orphanProof.routeVersion, routeUpdatedAt: orphanProof.routeUpdatedAt,
          providerConfigurationVersion: orphanProof.providerConfigurationVersion, quotaMultiplierBps: orphanProof.quotaMultiplierBps, routeFenceFingerprint: orphanProof.routeFenceFingerprint } }, db);
      const runningAuditBeforeTrash = await db.unifiedQuestionAudit.findUniqueOrThrow({
        where: { ownerUserId_confirmationId: { ownerUserId: owner.id, confirmationId: orphanProof.id } },
      });
      const runningReservationBeforeTrash = await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: orphanProof.id },
      });
      const runningTrash = await updateUnifiedQuestionPresentation(orphan.conversationId,
        { expectedRevision: 0, deleted: true }, owner, db);
      assert.equal(runningTrash.presentation.deleted, true, "a running zero-turn request can be trashed without waiting for reconciliation");
      assert.equal(runningTrash.presentation.presentationRevision, 1);
      const repeatedRunningTrash = await updateUnifiedQuestionPresentation(orphan.conversationId,
        { expectedRevision: 0, deleted: true }, owner, db);
      assert.equal(repeatedRunningTrash.presentation.presentationRevision, 1);
      const restoredRunning = await updateUnifiedQuestionPresentation(orphan.conversationId,
        { expectedRevision: 1, deleted: false }, owner, db);
      assert.equal(restoredRunning.presentation.deleted, false);
      assert.deepEqual(await db.unifiedQuestionAudit.findUniqueOrThrow({
        where: { ownerUserId_confirmationId: { ownerUserId: owner.id, confirmationId: orphanProof.id } },
      }), runningAuditBeforeTrash, "trash and restore leave a running audit untouched");
      assert.deepEqual(await db.platformTokenReservation.findFirstOrThrow({
        where: { userId: owner.id, unifiedQuestionConfirmationId: orphanProof.id },
      }), runningReservationBeforeTrash, "trash and restore leave the running hold untouched");
      assert.equal(await reconcileStaleUnifiedQuestionRequests(owner.id, db), 1);
      assert.equal(await reconcileStaleUnifiedQuestionRequests(owner.id, db), 0, "reconciliation is idempotent");
      assert.equal((await readRequest(orphan.confirmationId)).request.status, "unknown");
      assert.equal((await readRequest(orphan.confirmationId)).request.canResume, false, "an old crash without a checkpoint cannot invent a partial answer");
      assert.equal((await db.platformTokenReservation.findFirstOrThrow({ where: { unifiedQuestionConfirmationId: orphan.confirmationId } })).status, "held");
      assert.equal(await db.unifiedQuestionAudit.count({ where: { ownerUserId: owner.id, status: "running" } }), 0);

      // Clear provider rejections return unused reservations; quota and rate limits remain distinct.
      for (const [providerCode, expectedCode] of [["insufficient_quota", "AI_PROVIDER_QUOTA_EXHAUSTED"], ["rate_limit_exceeded", "AI_PROVIDER_RATE_LIMITED"]] as const) { for (const stream of [false, true]) {
        const rejectedInput = { ...firstInput, clientKey: `uq-rejected-${randomUUID()}` };
        const rejected = (await prepareUnifiedQuestion(rejectedInput, owner, db) as Prepared).confirmation;
        globalThis.fetch = async () => {
          dispatches++;
          const error = { error: { code: providerCode, message: "untrusted rejection" } };
          return stream ? new Response(`event: error\ndata: ${JSON.stringify(error)}\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(error, { status: 429 });
        };
        await assert.rejects(() => executeUnifiedQuestion({ ...rejectedInput, phase: "execute", conversationId: rejected.conversationId, confirmationId: rejected.confirmationId }, owner, db), error => unifiedCode(error) === expectedCode);
        assert.equal((await db.platformTokenReservation.findFirstOrThrow({ where: { unifiedQuestionConfirmationId: rejected.confirmationId } })).status, "released");
        assert.equal((await readRequest(rejected.confirmationId)).request.errorCode, expectedCode);
      } }
      const midstreamInput = { ...firstInput, clientKey: `uq-midstream-quota-${randomUUID()}` };
      const midstream = (await prepareUnifiedQuestion(midstreamInput, owner, db) as Prepared).confirmation;
      globalThis.fetch = async () => {
        dispatches++;
        const prefix = { choices: [{ delta: { content: '{"answer":"已经生成的内容' }, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(prefix)}\n\nevent: error\ndata: ${JSON.stringify({ error: { code: "insufficient_quota" } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      };
      await assert.rejects(() => executeUnifiedQuestion({ ...midstreamInput, phase: "execute", conversationId: midstream.conversationId, confirmationId: midstream.confirmationId }, owner, db), error => unifiedCode(error) === "UNIFIED_QUESTION_PROVIDER_UNCERTAIN");
      assert.equal((await db.platformTokenReservation.findFirstOrThrow({ where: { unifiedQuestionConfirmationId: midstream.confirmationId } })).status, "held", "a quota error after output is never treated as an unbilled rejection");
      assert.equal((await readRequest(midstream.confirmationId)).request.answer, "已经生成的内容");
      globalThis.fetch = successfulProvider;
      const exhaustedInput = { ...firstInput, clientKey: `uq-quota-${randomUUID()}` };
      const exhausted = (await prepareUnifiedQuestion(exhaustedInput, owner, db) as Prepared).confirmation;
      const balance = await db.platformTokenGrant.aggregate({ where: { userId: owner.id, remainingTokens: { gt: 0 } }, _sum: { remainingTokens: true } });
      const drainKey = `uq-quota-block-${randomUUID()}`;
      await reservePlatformTokens({ userId: owner.id, callKey: drainKey, operation: "autoExtract", modelId: "fixture", estimatedTokens: balance._sum.remainingTokens! }, db);
      const callsBeforeExhausted = dispatches;
      await assert.rejects(() => executeUnifiedQuestion({ ...exhaustedInput, phase: "execute", conversationId: exhausted.conversationId, confirmationId: exhausted.confirmationId }, owner, db), error => unifiedCode(error) === "AI_PLATFORM_TOKEN_EXHAUSTED");
      assert.equal(dispatches, callsBeforeExhausted, "local exhaustion is reported before provider dispatch");
      await releasePlatformTokenReservation({ userId: owner.id, callKey: drainKey }, db);
      const healthyInput = { ...firstInput, clientKey: `uq-healthy-${randomUUID()}` };
      const healthy = (await prepareUnifiedQuestion(healthyInput, owner, db) as Prepared).confirmation;
      const healthyResult = await executeUnifiedQuestion({ ...healthyInput, phase: "execute", conversationId: healthy.conversationId, confirmationId: healthy.confirmationId }, owner, db) as Conversation;
      assert.equal(healthyResult.conversation.turns.length, 1, "a later new conversation succeeds after rejection, stale recovery, and replenished quota");

    } finally {
      globalThis.fetch = originalFetch;
      if (originalMasterKeyPath === undefined) delete process.env.AI_PROJECT_OS_MASTER_KEY_FILE;
      else process.env.AI_PROJECT_OS_MASTER_KEY_FILE = originalMasterKeyPath;
      await keyFixture.cleanup();
      if (fixtureDb !== db) await fixtureDb.$disconnect();
      await db.$disconnect();
    }
  },
);

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { DATABASE_PRINCIPAL_TRIGGER_FUNCTION_MATRIX } from "../src/lib/database-principal-catalog";

const runner = readFileSync("scripts/run-database-principal-oid10-gate.ts", "utf8");
const reconcile = readFileSync("scripts/reconcile-database-principals.ts", "utf8");
const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { scripts?: Record<string, string> };

test("OID10 PostgreSQL gate is isolated, pinned, and self-cleaning", () => {
  assert.equal(packageJson.scripts?.["test:database-principal-oid10"], "tsx scripts/run-database-principal-oid10-gate.ts");
  const image = runner.match(/const POSTGRES_IMAGE = "([^"]+)";/u)?.[1];
  assert.match(image ?? "", /^pgvector\/pgvector:0\.8\.6-pg18-trixie@sha256:[a-f0-9]{64}$/u);
  assert.match(runner, /function ensurePinnedImage\(\)/u);
  assert.match(runner, /\["image", "pull", POSTGRES_IMAGE\]/u);
  assert.match(runner, /pinned-image-reinspect/u);
  assert.match(runner, /DATABASE_PRINCIPAL_OID10_DOCKER_UNAVAILABLE/u);
  assert.match(runner, /DATABASE_PRINCIPAL_OID10_PINNED_IMAGE_REGISTRY_FAILED/u);
  const firstInspect = runner.indexOf('["image", "inspect", POSTGRES_IMAGE');
  const pull = runner.indexOf('["image", "pull", POSTGRES_IMAGE');
  const secondInspect = runner.indexOf('["image", "inspect", POSTGRES_IMAGE', firstInspect + 1);
  const volumeCreate = runner.indexOf('["volume", "create"');
  assert.ok(firstInspect >= 0 && pull > firstInspect && secondInspect > pull && volumeCreate > secondInspect);
  assert.match(runner, /POSTGRES_USER=\$\{INITDB_ROLE\}/u);
  assert.match(runner, /row\.oid !== "10"/u);
  assert.match(runner, /FROM pg_authid/u);
  assert.match(runner, /FROM pg_auth_members/u);
  assert.match(runner, /pg_shdepend/u);
  assert.match(runner, /docker.*restart|\["restart", resources\.container\]/u);
  assert.match(runner, /DATABASE_PRINCIPAL_LEGACY_BOOTSTRAP_URL/u);
  assert.match(runner, /migrate-noop-before-retry/u);
  assert.match(runner, /migrate-noop-post-restart/u);
  const migrationCount = readdirSync("prisma/migrations", { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).length;
  const expectedMigrationCount = Number(runner.match(/const EXPECTED_MIGRATION_COUNT = (\d+);/u)?.[1]);
  assert.equal(expectedMigrationCount, migrationCount, "OID10 gate must expect every checked-in migration");
  assert.match(runner, /\["rm", "--force", resources\.container\]/u);
  assert.match(runner, /\["volume", "rm", resources\.volume\]/u);
  assert.match(runner, /\["network", "rm", resources\.network\]/u);
  assert.doesNotMatch(runner, /volume\s+prune|down\s+-v|rm\s+-rf|REASSIGN\s+OWNED\s+BY|DROP\s+EXTENSION/iu);
  assert.doesNotMatch(runner, /UPDATE\s+pg_(?:extension|shdepend)/iu);
  assert.ok(DATABASE_PRINCIPAL_TRIGGER_FUNCTION_MATRIX.some((trigger) => trigger.name === "personal_semantic_token_reservation_guard"));
  const triggerAclReconciliationStart = reconcile.indexOf("for (const trigger of DATABASE_PRINCIPAL_TRIGGER_FUNCTION_MATRIX)");
  const triggerAclReconciliationEnd = reconcile.indexOf("const seenPrivateSignatures", triggerAclReconciliationStart);
  const triggerAclReconciliation = reconcile.slice(triggerAclReconciliationStart, triggerAclReconciliationEnd);
  assert.ok(triggerAclReconciliationStart >= 0 && triggerAclReconciliationEnd > triggerAclReconciliationStart);
  assert.match(triggerAclReconciliation, /REVOKE ALL ON FUNCTION \$\{signature\} FROM PUBLIC, \$\{quoteIdentifier\(RUNTIME_DATABASE_PRINCIPAL\)\}, \$\{quoteIdentifier\(ENTITLEMENT_WRITER_DATABASE_PRINCIPAL\)\}, \$\{quoteIdentifier\(GIT_AUTOMATION_WORKER_DATABASE_PRINCIPAL\)\}/u);
  assert.match(reconcile, /triggerRows\.rows\.length !== DATABASE_PRINCIPAL_TRIGGER_FUNCTION_MATRIX\.length/u);
});

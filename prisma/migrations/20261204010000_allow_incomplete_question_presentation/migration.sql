CREATE OR REPLACE FUNCTION "unified_question_presentation_guard"()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  previous_revision INTEGER;
  previous_title VARCHAR(120);
  previous_pinned BOOLEAN;
  previous_archived BOOLEAN;
  previous_deleted BOOLEAN;
  completed_head UUID;
  latest_audit_status TEXT;
  deletion_state_only BOOLEAN;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'unified question display revisions are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('app.unified_question_mutation_context', true) IS DISTINCT FROM 'service-v1' THEN
    RAISE EXCEPTION 'unified question display revision requires service context' USING ERRCODE = 'check_violation';
  END IF;
  -- Serialize lifecycle revisions and inspect their latest immutable state under the owner lock.
  SELECT "headTurnId" INTO completed_head FROM "UnifiedQuestionConversation"
    WHERE "ownerUserId" = NEW."ownerUserId" AND "id" = NEW."conversationId" FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unified question display revision requires an owned conversation' USING ERRCODE = 'check_violation';
  END IF;
  SELECT "revision", "title", "pinned", "archived", "deleted"
    INTO previous_revision, previous_title, previous_pinned, previous_archived, previous_deleted
    FROM "UnifiedQuestionPresentationRevision"
    WHERE "ownerUserId" = NEW."ownerUserId" AND "conversationId" = NEW."conversationId"
    ORDER BY "revision" DESC LIMIT 1;
  IF NOT FOUND THEN
    previous_revision := 0;
    previous_title := NULL;
    previous_pinned := false;
    previous_archived := false;
    previous_deleted := false;
  END IF;
  IF NEW."revision" <> previous_revision + 1 THEN
    RAISE EXCEPTION 'unified question display revision must append' USING ERRCODE = 'check_violation';
  END IF;
  deletion_state_only := NEW."title" IS NOT DISTINCT FROM previous_title
    AND NEW."pinned" IS NOT DISTINCT FROM previous_pinned
    AND NEW."archived" IS NOT DISTINCT FROM previous_archived
    AND NEW."deleted" IS DISTINCT FROM previous_deleted;
  IF completed_head IS NULL AND NOT deletion_state_only THEN
    SELECT audit."status"::text INTO latest_audit_status
    FROM "UnifiedQuestionConfirmation" confirmation
    JOIN "UnifiedQuestionAudit" audit
      ON audit."ownerUserId" = confirmation."ownerUserId"
      AND audit."confirmationId" = confirmation."id"
    WHERE confirmation."ownerUserId" = NEW."ownerUserId"
      AND confirmation."conversationId" = NEW."conversationId"
      AND confirmation."status" = 'consumed'::"UnifiedQuestionConfirmationStatus"
    ORDER BY confirmation."consumedAt" DESC, confirmation."id" DESC
    LIMIT 1;
    IF latest_audit_status IS NULL OR latest_audit_status = 'succeeded' THEN
      RAISE EXCEPTION 'unified question display revision requires a completed turn, unsuccessful audited request, or deletion-only transition' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

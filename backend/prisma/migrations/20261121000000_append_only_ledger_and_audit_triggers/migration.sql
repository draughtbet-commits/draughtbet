-- LOG-01: Database-level append-only immutability triggers for financial ledger and admin audit tables.
-- Prevents any UPDATE or DELETE on "AdminAuditLog", "LedgerTransaction", and "LedgerEntry".
-- Reversible via companion down.sql (drops the triggers and trigger function).

CREATE OR REPLACE FUNCTION prevent_append_only_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table "%" is append-only; % operations are prohibited', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_admin_audit_log_immutable'
  ) THEN
    CREATE TRIGGER trg_admin_audit_log_immutable
    BEFORE UPDATE OR DELETE ON "AdminAuditLog"
    FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_ledger_transaction_immutable'
  ) THEN
    CREATE TRIGGER trg_ledger_transaction_immutable
    BEFORE UPDATE OR DELETE ON "LedgerTransaction"
    FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_ledger_entry_immutable'
  ) THEN
    CREATE TRIGGER trg_ledger_entry_immutable
    BEFORE UPDATE OR DELETE ON "LedgerEntry"
    FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();
  END IF;
END $$;

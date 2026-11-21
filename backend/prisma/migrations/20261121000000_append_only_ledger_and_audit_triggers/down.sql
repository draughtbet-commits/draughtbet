-- Reversible rollback for 20261121000000_append_only_ledger_and_audit_triggers
DROP TRIGGER IF EXISTS trg_admin_audit_log_immutable ON "AdminAuditLog";
DROP TRIGGER IF EXISTS trg_ledger_transaction_immutable ON "LedgerTransaction";
DROP TRIGGER IF EXISTS trg_ledger_entry_immutable ON "LedgerEntry";
DROP FUNCTION IF EXISTS prevent_append_only_mutation();

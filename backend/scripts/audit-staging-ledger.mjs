import prisma from '../src/utils/db.js';

async function auditStagingLedger() {
  console.log('=== STARTING DRAUGHTBET STAGING LEDGER AUDIT ===\n');

  const report = {
    transactionsCount: 0,
    entriesCount: 0,
    unbalancedTransactions: [],
    emptyTransactions: [],
    singleEntryTransactions: [],
    accountBalances: {},
    negativeAccounts: [],
    walletsCount: 0,
    walletDiscrepancies: [],
    lockedFundsDiscrepancies: [],
    withdrawalDiscrepancies: [],
    escrowDiscrepancies: [],
    duplicateDeposits: [],
    triggersStatus: []
  };

  // 1. Audit all Ledger Transactions and Entries
  const transactions = await prisma.ledgerTransaction.findMany({
    include: { entries: true }
  });
  report.transactionsCount = transactions.length;

  let totalEntries = 0;
  for (const tx of transactions) {
    totalEntries += tx.entries.length;
    if (tx.entries.length === 0) {
      report.emptyTransactions.push({ id: tx.id, type: tx.type, description: tx.description });
    } else if (tx.entries.length === 1) {
      report.singleEntryTransactions.push({ id: tx.id, type: tx.type, amount: tx.entries[0].amountMinorUnits.toString() });
    }

    const sum = tx.entries.reduce((acc, e) => acc + BigInt(e.amountMinorUnits), 0n);
    if (sum !== 0n) {
      report.unbalancedTransactions.push({
        id: tx.id,
        type: tx.type,
        sum: sum.toString(),
        entries: tx.entries.map(e => ({ id: e.id, accountId: e.accountId, amount: e.amountMinorUnits.toString() }))
      });
    }

    // Accumulate account balances
    for (const e of tx.entries) {
      const cur = report.accountBalances[e.accountId] || 0n;
      report.accountBalances[e.accountId] = cur + BigInt(e.amountMinorUnits);
    }
  }
  report.entriesCount = totalEntries;

  // 2. Check for negative account balances
  for (const [accountId, balance] of Object.entries(report.accountBalances)) {
    // Normal user accounts should not have negative net balance
    if (balance < 0n && !accountId.startsWith('system:')) {
      report.negativeAccounts.push({ accountId, balance: balance.toString() });
    }
  }

  // 3. Compare Wallet table balances with Ledger-derived balances
  const wallets = await prisma.wallet.findMany();
  report.walletsCount = wallets.length;

  for (const w of wallets) {
    const userAccountId = `user:${w.userId}:${w.currency}`;
    const ledgerBalance = report.accountBalances[userAccountId] || 0n;
    const walletBalance = BigInt(w.balanceMinorUnits || 0);

    if (ledgerBalance !== walletBalance) {
      report.walletDiscrepancies.push({
        userId: w.userId,
        currency: w.currency,
        walletBalanceMinorUnits: walletBalance.toString(),
        ledgerDerivedMinorUnits: ledgerBalance.toString(),
        difference: (walletBalance - ledgerBalance).toString()
      });
    }
  }

  // 4. Verify locked funds against active stake reservations
  const activeReservations = await prisma.stakeReservation.findMany({
    where: { status: 'RESERVED' }
  });

  const expectedLockedByUser = {};
  for (const r of activeReservations) {
    expectedLockedByUser[r.userId] = (expectedLockedByUser[r.userId] || 0n) + BigInt(r.amountMinorUnits);
  }

  for (const w of wallets) {
    const expectedLocked = expectedLockedByUser[w.userId] || 0n;
    const actualLocked = BigInt(w.lockedMinorUnits || 0);

    if (actualLocked !== expectedLocked) {
      report.lockedFundsDiscrepancies.push({
        userId: w.userId,
        actualLocked: actualLocked.toString(),
        expectedFromReservations: expectedLocked.toString()
      });
    }
  }

  // 5. Verify duplicate deposits
  const depositIntents = await prisma.depositIntent.findMany();
  const seenRefs = new Set();
  for (const pt of depositIntents) {
    if (seenRefs.has(pt.reference)) {
      report.duplicateDeposits.push({ reference: pt.reference, id: pt.id, status: pt.status });
    }
    seenRefs.add(pt.reference);
  }

  // 6. Check append-only triggers in PostgreSQL information_schema
  const triggers = await prisma.$queryRawUnsafe(`
    SELECT event_object_table, trigger_name, action_timing, event_manipulation 
    FROM information_schema.triggers 
    WHERE trigger_name LIKE 'trg_%_immutable'
    ORDER BY event_object_table, trigger_name, event_manipulation;
  `);
  report.triggersStatus = triggers;

  console.log('AUDIT REPORT SUMMARY:');
  console.log('- Total Transactions:', report.transactionsCount);
  console.log('- Total Entries:', report.entriesCount);
  console.log('- Unbalanced Transactions:', report.unbalancedTransactions.length);
  console.log('- Empty Transactions:', report.emptyTransactions.length);
  console.log('- Single Entry Transactions:', report.singleEntryTransactions.length);
  console.log('- Negative Non-System Accounts:', report.negativeAccounts.length);
  console.log('- Total Wallets:', report.walletsCount);
  console.log('- Wallet Discrepancies:', report.walletDiscrepancies.length);
  console.log('- Locked Funds Discrepancies:', report.lockedFundsDiscrepancies.length);
  console.log('- Duplicate Deposits:', report.duplicateDeposits.length);
  console.log('- Active Immutability Triggers:', report.triggersStatus.length);

  console.log('\nAccount Balances:');
  for (const [acc, bal] of Object.entries(report.accountBalances)) {
    console.log(`  ${acc}: ${bal.toString()}`);
  }

  if (report.unbalancedTransactions.length > 0) {
    console.log('\nUNBALANCED TRANSACTIONS:', JSON.stringify(report.unbalancedTransactions, null, 2));
  }
  if (report.singleEntryTransactions.length > 0) {
    console.log('\nSINGLE ENTRY TRANSACTIONS:', JSON.stringify(report.singleEntryTransactions, null, 2));
  }
  if (report.emptyTransactions.length > 0) {
    console.log('\nEMPTY TRANSACTIONS:', JSON.stringify(report.emptyTransactions, null, 2));
  }
  if (report.walletDiscrepancies.length > 0) {
    console.log('\nWALLET DISCREPANCIES:', JSON.stringify(report.walletDiscrepancies, null, 2));
  }
  if (report.lockedFundsDiscrepancies.length > 0) {
    console.log('\nLOCKED FUNDS DISCREPANCIES:', JSON.stringify(report.lockedFundsDiscrepancies, null, 2));
  }
  if (report.triggersStatus.length > 0) {
    console.log('\nIMMUTABILITY TRIGGERS:');
    report.triggersStatus.forEach(t => console.log(`  ${t.event_object_table} -> ${t.trigger_name} (${t.event_manipulation})`));
  }
}

auditStagingLedger()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Audit failed with error:', err);
    process.exit(1);
  });

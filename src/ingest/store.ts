/**
 * Ingestion persistence (I2): raw_events upserts, per-contract cursors, and
 * explicit gap rows — all transactional so a killed process either committed
 * a whole window (events + cursor) or nothing at all.
 */

import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database, EventSource } from '../db/index.js';
import type { RawEventRow } from './normalize.js';
import { decodeStoredEvent, type DecodeOptions, type DecodedEventRecord } from '../parser/wasm.js';
import { projectProposal, projectProposalState, projectVote } from './project.js';

export type Db = Kysely<Database> | Transaction<Database>;

export const RAW_EVENT_KEY = [
  'ledger',
  'tx_hash',
  'op_index',
  'event_index',
] as const;

/**
 * Insert rows idempotently. ON CONFLICT DO NOTHING: raw rows are immutable,
 * so a re-run of the same window cannot change committed state (restart tests
 * assert byte-identical convergence) and `source` is never flipped by a
 * later write. Duplicates *within* the batch are folded first — Postgres
 * rejects a VALUES list that touches the same key twice in one INSERT.
 *
 * Returns the number of rows actually inserted.
 */
export async function insertRawEvents(db: Db, rows: readonly RawEventRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const unique = new Map<string, RawEventRow>();
  for (const r of rows) {
    unique.set(`${r.ledger}|${r.tx_hash}|${r.op_index}|${r.event_index}`, r);
  }
  const result = await db
    .insertInto('raw_events')
    .values([...unique.values()].map((r) => ({ ...r, topics: JSON.stringify(r.topics) })))
    .onConflict((oc) => oc.columns([...RAW_EVENT_KEY]).doNothing())
    .executeTakeFirst();
  return Number(result?.numInsertedOrUpdatedRows ?? 0);
}

export interface StoredDecode {
  raw: RawEventRow;
  decoded: DecodedEventRecord;
}

/**
 * Decode a batch once, folding duplicate keys (Postgres rejects a VALUES list
 * that touches the same key twice). The result feeds both `decoded_events`
 * and the proposal projection, so the two can never disagree about what one
 * event decoded to.
 */
export function buildDecodeRecords(
  rows: readonly RawEventRow[],
  options: DecodeOptions = {},
): StoredDecode[] {
  const unique = new Map<string, RawEventRow>();
  for (const row of rows) unique.set(`${row.ledger}|${row.tx_hash}|${row.op_index}|${row.event_index}`, row);
  return [...unique.values()].map((raw) => ({
    raw,
    decoded: decodeStoredEvent({
      contractId: raw.contract_id,
      ledger: raw.ledger,
      txHash: raw.tx_hash,
      topics: raw.topics,
      value: raw.value,
      source: raw.source,
    }, options),
  }));
}

export async function persistDecodedEvents(
  db: Db,
  rows: readonly RawEventRow[],
  options: DecodeOptions = {},
): Promise<StoredDecode[]> {
  const records = buildDecodeRecords(rows, options);
  if (records.length === 0) return [];
  await db
    .insertInto('decoded_events')
    .values(records.map(({ raw, decoded }) => ({
      ledger: raw.ledger,
      tx_hash: raw.tx_hash,
      op_index: raw.op_index,
      event_index: raw.event_index,
      parser_version: decoded.parserVersion,
      governor: decoded.governor,
      topics: JSON.stringify(decoded.topics),
      payload: JSON.stringify(decoded.payload),
      decoding: decoded.decoding,
    })))
    .onConflict((oc) => oc.columns([...RAW_EVENT_KEY]).doUpdateSet({
      parser_version: sql`excluded.parser_version`,
      governor: sql`excluded.governor`,
      topics: sql`excluded.topics`,
      payload: sql`excluded.payload`,
      decoding: sql`excluded.decoding`,
      decoded_at: sql`now()`,
    }))
    .execute();
  return records;
}

/**
 * Persist the proposal projection for a batch of decode records. Idempotent:
 * re-processing the same event refreshes calls/decoding (a parser pin bump can
 * improve them) while `proposal_created` remains the only source of identity.
 *
 * Returns the number of proposal rows projected.
 */
export async function persistProposals(db: Db, records: readonly StoredDecode[]): Promise<number> {
  const projections = records
    .map(({ raw, decoded }) => projectProposal(raw, decoded))
    .filter((p): p is NonNullable<typeof p> => p !== undefined);
  if (projections.length === 0) return 0;
  await db
    .insertInto('proposals')
    .values(projections.map((p) => ({ ...p, calls: JSON.stringify(p.calls) })))
    .onConflict((oc) => oc.columns(['contract_id', 'proposal_id']).doUpdateSet({
      governor: sql`excluded.governor`,
      created_ledger: sql`excluded.created_ledger`,
      created_tx_hash: sql`excluded.created_tx_hash`,
      proposer: sql`excluded.proposer`,
      title: sql`excluded.title`,
      description: sql`excluded.description`,
      vote_start: sql`excluded.vote_start`,
      vote_end: sql`excluded.vote_end`,
      calls: sql`excluded.calls`,
      decoding: sql`excluded.decoding`,
      parser_version: sql`excluded.parser_version`,
      projected_at: sql`now()`,
    }))
    .execute();
  return projections.length;
}

/**
 * Persist the vote projection for a batch of decode records. Idempotent:
 * re-processing the same event refreshes the decoded support/amount (a parser
 * pin bump can improve them) under the event's own key.
 *
 * Returns the number of vote rows projected.
 */
export async function persistVotes(db: Db, records: readonly StoredDecode[]): Promise<number> {
  const projections = records
    .map(({ raw, decoded }) => projectVote(raw, decoded))
    .filter((v): v is NonNullable<typeof v> => v !== undefined);
  if (projections.length === 0) return 0;
  const unique = new Map<string, (typeof projections)[number]>();
  for (const vote of projections) {
    unique.set(
      `${vote.contract_id}|${vote.proposal_id}|${vote.voter}|${vote.ledger}|${vote.tx_hash}|${vote.event_index}`,
      vote,
    );
  }
  await db
    .insertInto('votes')
    .values([...unique.values()])
    .onConflict((oc) =>
      oc
        .columns(['contract_id', 'proposal_id', 'voter', 'ledger', 'tx_hash', 'event_index'])
        .doUpdateSet({
          support: sql`excluded.support`,
          amount: sql`excluded.amount`,
          source: sql`excluded.source`,
          decoding: sql`excluded.decoding`,
          projected_at: sql`now()`,
        }),
    )
    .execute();
  return unique.size;
}

/**
 * Apply lifecycle events (`proposal_voting_closed`, `proposal_executed`, …) to
 * existing proposal rows. Never inserts: a lifecycle event whose
 * `proposal_created` row is missing leaves the table untouched rather than
 * synthesizing a proposal. Returns the number of rows updated.
 */
export async function persistProposalStates(
  db: Db,
  records: readonly StoredDecode[],
): Promise<number> {
  const projections = records
    .map(({ raw, decoded }) => projectProposalState(raw, decoded))
    .filter((s): s is NonNullable<typeof s> => s !== undefined);
  if (projections.length === 0) return 0;
  let updated = 0;
  for (const projection of projections) {
    const result = await db
      .updateTable('proposals')
      .set({ state: projection.state })
      .where('contract_id', '=', projection.contract_id)
      .where('proposal_id', '=', projection.proposal_id)
      .executeTakeFirst();
    updated += Number(result.numUpdatedRows ?? 0);
  }
  return updated;
}

export async function getCursor(db: Db, contractId: string): Promise<number | undefined> {
  const row = await db
    .selectFrom('ingest_cursors')
    .select('last_ledger')
    .where('contract_id', '=', contractId)
    .executeTakeFirst();
  return row?.last_ledger;
}

/** Insert-or-move-forward the cursor. Never moves backward (stale writer safe). */
export async function advanceCursor(db: Db, contractId: string, lastLedger: number): Promise<void> {
  await sql`
    INSERT INTO ingest_cursors (contract_id, last_ledger)
    VALUES (${contractId}, ${lastLedger})
    ON CONFLICT (contract_id) DO UPDATE
      SET last_ledger = GREATEST(ingest_cursors.last_ledger, EXCLUDED.last_ledger),
          updated_at = now()
  `.execute(db);
}

export interface IngestGap {
  contractId: string;
  fromLedger: number;
  toLedger: number;
  reason: string;
}

/** Record a gap. Idempotent: re-detecting the same range keeps one row. */
export async function recordGap(db: Db, gap: IngestGap): Promise<boolean> {
  if (gap.fromLedger > gap.toLedger) {
    throw new Error(
      `gap from_ledger ${gap.fromLedger} > to_ledger ${gap.toLedger} (contract ${gap.contractId})`,
    );
  }
  const result = await db
    .insertInto('ingest_gaps')
    .values({
      contract_id: gap.contractId,
      from_ledger: gap.fromLedger,
      to_ledger: gap.toLedger,
      reason: gap.reason,
    })
    .onConflict((oc) => oc.columns(['contract_id', 'from_ledger', 'to_ledger']).doNothing())
    .executeTakeFirst();
  return Number(result?.numInsertedOrUpdatedRows ?? 0) > 0;
}

export async function listGaps(db: Db): Promise<
  { contract_id: string; from_ledger: number; to_ledger: number; reason: string }[]
> {
  return db
    .selectFrom('ingest_gaps')
    .select(['contract_id', 'from_ledger', 'to_ledger', 'reason'])
    .orderBy('contract_id')
    .orderBy('from_ledger')
    .execute();
}

export async function hasOpenGaps(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom('ingest_gaps')
    .select('contract_id')
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Commit one window atomically: raw rows + the cursor advance. A crash
 * between windows (or mid-transaction) leaves the cursor behind the events,
 * and the window is re-fetched idempotently on restart.
 */
export async function commitWindow(
  db: Db,
  args: { contractId: string; windowEnd: number; rows: readonly RawEventRow[] },
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const inserted = await insertRawEvents(trx, args.rows);
    const decoded = await persistDecodedEvents(trx, args.rows);
    await persistProposals(trx, decoded);
    await persistVotes(trx, decoded);
    await persistProposalStates(trx, decoded);
    await advanceCursor(trx, args.contractId, args.windowEnd);
    return inserted;
  });
}

export interface SourceCounts {
  live: number;
  fixtureReplay: number;
}

export async function countRawEventsBySource(db: Db): Promise<SourceCounts> {
  const rows = await db
    .selectFrom('raw_events')
    .select(['source', (eb) => eb.fn.countAll<number>().as('n')])
    .groupBy('source')
    .execute();
  const counts: SourceCounts = { live: 0, fixtureReplay: 0 };
  for (const r of rows) {
    const n = Number(r.n);
    if (r.source === 'live') counts.live = n;
    else if (r.source === 'fixture-replay') counts.fixtureReplay = n;
  }
  return counts;
}

export type { EventSource };

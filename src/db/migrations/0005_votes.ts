import { sql, type Kysely } from 'kysely';
import type { Database } from '../index.js';

/**
 * 0005_votes — vote projection (I6).
 *
 * `votes` is the queryable projection of VERIFIED `vote_cast` events. Each row
 * keeps the event's own identity (ledger, tx, event index) so a vote can always
 * be traced back to one committed raw event; the same voter voting twice on the
 * same proposal is a state change and therefore a distinct row.
 *
 * `support` is a closed set. A support value the adapter could not map is
 * stored as UNVERIFIED and excluded from tally sums — never guessed into
 * AGAINST.
 *
 * `proposals` gains the lifecycle fields the proposal page needs. The defaults
 * are explicit: a proposal with no lifecycle event and no captured chain read
 * is `UNVERIFIED`, not `OPEN`.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`
    ALTER TABLE proposals
      ADD COLUMN IF NOT EXISTS description text,
      ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'UNVERIFIED',
      ADD COLUMN IF NOT EXISTS vote_start bigint,
      ADD COLUMN IF NOT EXISTS vote_end bigint
  `.execute(db);
  await sql`
    ALTER TABLE proposals
      ADD CONSTRAINT proposals_state_check
      CHECK (state IN ('OPEN', 'SUCCESSFUL', 'DEFEATED', 'EXPIRED', 'EXECUTED', 'CANCELED', 'UNVERIFIED'))
  `.execute(db);
  await sql`
    CREATE TABLE votes (
      contract_id  text        NOT NULL,
      proposal_id  text        NOT NULL,
      voter        text        NOT NULL,
      support      text        NOT NULL CHECK (support IN ('AGAINST', 'FOR', 'ABSTAIN', 'UNVERIFIED')),
      amount       numeric(39,0) NOT NULL,
      ledger       bigint      NOT NULL,
      tx_hash      text        NOT NULL,
      event_index  integer     NOT NULL,
      source       text        NOT NULL CHECK (source IN ('live', 'fixture-replay')),
      decoding     text        NOT NULL CHECK (decoding IN ('VERIFIED', 'UNVERIFIED')),
      projected_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (contract_id, proposal_id, voter, ledger, tx_hash, event_index)
    )
  `.execute(db);
  await sql`
    CREATE INDEX votes_proposal_idx ON votes (contract_id, proposal_id, ledger)
  `.execute(db);
  await sql`
    CREATE INDEX votes_voter_idx ON votes (voter, ledger)
  `.execute(db);
}

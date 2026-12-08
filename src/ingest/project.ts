/**
 * Proposal projection (I5): turn a verified `proposal_created` decode record
 * into the row the `proposal` GraphQL field reads.
 *
 * Pure and fail-loud-at-the-boundary: it never guesses a proposal id, a
 * proposer or a risk tier. If the pinned parser cannot decode the stored
 * action into calls, the row is kept as UNVERIFIED with an empty call list —
 * dropping it would turn a decode failure into "proposal does not exist".
 *
 * It consumes the same `decoded_events` record every other read path uses, so
 * live ingestion and fixture replay produce identical projections.
 */

import type { EventSource, ProposalState, VoteSupport } from '../db/index.js';
import type { RawEventRow } from './normalize.js';
import {
  decodeScript3Proposal,
  type DecodedCallJson,
  type DecodedEventRecord,
} from '../parser/wasm.js';

export interface ProposalProjection {
  contract_id: string;
  governor: string;
  proposal_id: string;
  created_ledger: number;
  created_tx_hash: string;
  proposer: string | null;
  title: string | null;
  description: string | null;
  /** No lifecycle event has been seen yet: the state is unknown, not OPEN. */
  state: ProposalState;
  vote_start: number | null;
  vote_end: number | null;
  calls: DecodedCallJson[];
  decoding: 'VERIFIED' | 'UNVERIFIED';
  parser_version: string;
}

interface Script3CreatedPayload {
  proposal_id: number;
  proposer: string;
  title: string;
  description: string;
  action: unknown;
  vote_start: number;
  vote_end: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Structural check for a Script3 `proposal_created` payload. Deliberately
 * structural rather than name-based: the decoded payload is the parser's
 * documented output shape, and a missing field must not half-project.
 */
export function asScript3CreatedPayload(value: unknown): Script3CreatedPayload | undefined {
  if (!isRecord(value)) return undefined;
  const {
    proposal_id: proposalId,
    proposer,
    title,
    description,
    action,
    vote_start: voteStart,
    vote_end: voteEnd,
  } = value;
  if (typeof proposalId !== 'number' || !Number.isSafeInteger(proposalId) || proposalId < 0) {
    return undefined;
  }
  if (typeof proposer !== 'string' || proposer === '') return undefined;
  if (typeof title !== 'string' || typeof description !== 'string') return undefined;
  if (typeof voteStart !== 'number' || typeof voteEnd !== 'number') return undefined;
  if (action === undefined) return undefined;
  return {
    proposal_id: proposalId,
    proposer,
    title,
    description,
    action,
    vote_start: voteStart,
    vote_end: voteEnd,
  };
}

/**
 * Project one stored decode record. Returns `undefined` unless the event is a
 * VERIFIED Script3 `proposal_created` — everything else belongs to another
 * projection (votes, delegates) or stays in `decoded_events` only.
 */
export function projectProposal(
  raw: RawEventRow,
  decoded: DecodedEventRecord,
): ProposalProjection | undefined {
  if (decoded.decoding !== 'VERIFIED') return undefined;
  const payload = isRecord(decoded.payload) ? decoded.payload['normalized'] : undefined;
  const created = asScript3CreatedPayload(payload);
  if (created === undefined) return undefined;

  let calls: DecodedCallJson[] = [];
  let decoding: 'VERIFIED' | 'UNVERIFIED' = 'UNVERIFIED';
  try {
    const proposal = decodeScript3Proposal(
      {
        proposal_id: created.proposal_id,
        title: created.title,
        description: created.description,
        creator: created.proposer,
        action: created.action,
        vote_start: created.vote_start,
        vote_end: created.vote_end,
      },
      // The governor id is the one contextual input the event stream actually
      // determines: it lets `self_call` fire when a proposal targets the
      // governor itself. Treasury addresses and a value threshold are operator
      // configuration the indexer does not have, so they are not invented.
      JSON.stringify({ governor: raw.contract_id }),
    );
    calls = proposal.calls;
    decoding = proposal.decoding === 'verified' ? 'VERIFIED' : 'UNVERIFIED';
  } catch {
    // The event itself verified; only the action→calls projection failed.
    // Keep the proposal with an explicit UNVERIFIED status instead of
    // pretending no such proposal was created.
    calls = [];
    decoding = 'UNVERIFIED';
  }

  return {
    contract_id: raw.contract_id,
    governor: decoded.governor,
    proposal_id: String(created.proposal_id),
    created_ledger: raw.ledger,
    created_tx_hash: raw.tx_hash,
    proposer: created.proposer,
    title: created.title,
    description: created.description,
    state: 'UNVERIFIED',
    vote_start: Number.isSafeInteger(created.vote_start) ? created.vote_start : null,
    vote_end: Number.isSafeInteger(created.vote_end) ? created.vote_end : null,
    calls,
    decoding,
    parser_version: decoded.parserVersion,
  };
}

export interface VoteProjection {
  contract_id: string;
  proposal_id: string;
  voter: string;
  support: VoteSupport;
  /** i128 as a lossless decimal string. */
  amount: string;
  ledger: number;
  tx_hash: string;
  event_index: number;
  source: EventSource;
  decoding: 'VERIFIED' | 'UNVERIFIED';
}

interface Script3VotePayload {
  proposal_id: number;
  voter: string;
  support: number;
  amount: string;
}

/** Structural check for a Script3 `vote_cast` payload (u32 id, i128 amount). */
export function asScript3VotePayload(value: unknown): Script3VotePayload | undefined {
  if (!isRecord(value)) return undefined;
  const { proposal_id: proposalId, voter, support, amount } = value;
  if (typeof proposalId !== 'number' || !Number.isSafeInteger(proposalId) || proposalId < 0) {
    return undefined;
  }
  if (typeof voter !== 'string' || voter === '') return undefined;
  if (typeof support !== 'number' || !Number.isSafeInteger(support)) return undefined;
  // i128 arrives as a decimal string; a non-string would silently lose precision.
  if (typeof amount !== 'string' || !/^-?\d+$/.test(amount)) return undefined;
  return { proposal_id: proposalId, voter, support, amount };
}

/**
 * Support values are the governor's own encoding (0 against, 1 for, 2 abstain).
 * Anything outside that set is stored as UNVERIFIED and excluded from tally
 * sums — never folded into AGAINST.
 */
export function supportFromCode(code: number): VoteSupport {
  switch (code) {
    case 0:
      return 'AGAINST';
    case 1:
      return 'FOR';
    case 2:
      return 'ABSTAIN';
    default:
      return 'UNVERIFIED';
  }
}

/**
 * Project one stored decode record into the votes table. Returns `undefined`
 * for anything that is not a VERIFIED vote event with the documented shape.
 */
export function projectVote(
  raw: RawEventRow,
  decoded: DecodedEventRecord,
): VoteProjection | undefined {
  if (decoded.decoding !== 'VERIFIED') return undefined;
  const payload = isRecord(decoded.payload) ? decoded.payload['normalized'] : undefined;
  const vote = asScript3VotePayload(payload);
  if (vote === undefined) return undefined;
  return {
    contract_id: raw.contract_id,
    proposal_id: String(vote.proposal_id),
    voter: vote.voter,
    support: supportFromCode(vote.support),
    amount: vote.amount,
    ledger: raw.ledger,
    tx_hash: raw.tx_hash,
    event_index: raw.event_index,
    source: raw.source,
    decoding: 'VERIFIED',
  };
}

export interface ProposalStateProjection {
  contract_id: string;
  proposal_id: string;
  state: ProposalState;
}

const LIFECYCLE_STATES: Record<string, ProposalState> = {
  open: 'OPEN',
  successful: 'SUCCESSFUL',
  defeated: 'DEFEATED',
  executed: 'EXECUTED',
  expired: 'EXPIRED',
  canceled: 'CANCELED',
};

/**
 * Project a lifecycle event (`proposal_voting_closed`, `proposal_executed`,
 * `proposal_canceled`, `proposal_expired`) onto the proposal row. A status the
 * adapter rendered but this map does not know stays UNVERIFIED.
 */
export function projectProposalState(
  raw: RawEventRow,
  decoded: DecodedEventRecord,
): ProposalStateProjection | undefined {
  if (decoded.decoding !== 'VERIFIED') return undefined;
  const payload = isRecord(decoded.payload) ? decoded.payload['normalized'] : undefined;
  if (!isRecord(payload)) return undefined;
  const id = payload['proposal_id'];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return undefined;

  const rawStatus = payload['status'];
  const state =
    typeof rawStatus === 'string' ? LIFECYCLE_STATES[rawStatus.toLowerCase()] : undefined;
  if (state === undefined) return undefined;
  return { contract_id: raw.contract_id, proposal_id: String(id), state };
}

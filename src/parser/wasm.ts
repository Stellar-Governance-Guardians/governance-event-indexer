import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

interface ParserWasm {
  matches_event(contractId: string, ledger: number, txHash: string, topicsJson: string, value: string): boolean;
  normalize_event(contractId: string, ledger: number, txHash: string, topicsJson: string, value: string): string;
  /** Present from parser `0.1.0-alpha.4`; absent in older pins. */
  normalize_event_for_contract?(
    governorContractId: string,
    contractId: string,
    ledger: number,
    txHash: string,
    topicsJson: string,
    value: string,
  ): string | undefined;
  script3_decode_proposal(stateJson: string, riskContextJson: string): string;
}

/** One `DecodedCall` exactly as the pinned parser serializes it. */
export interface DecodedCallJson {
  contract_id: string;
  function_name: string;
  arguments: unknown;
  decoding: 'verified' | 'unverified';
  risk: { tier: string; matched_rule: string; verified: boolean };
}

/** One `DecodedProposal` exactly as the pinned parser serializes it. */
export interface DecodedProposalJson {
  governor: string;
  proposal_id: string;
  proposer: string | null;
  calls: DecodedCallJson[];
  decoding: 'verified' | 'unverified';
}

export interface NormalizedGraphqlEvent {
  governor: string;
  topics: string[];
  ledger: number;
  txHash: string;
  contractId: string;
  payload: Record<string, unknown>;
  decoding: 'VERIFIED' | 'UNVERIFIED';
}

let parser: ParserWasm | undefined;
let pinnedVersion: string | undefined;

export function parserVersion(): string {
  pinnedVersion ??= (JSON.parse(readFileSync(join(process.cwd(), 'parser.lock'), 'utf8')) as { version: string }).version;
  return pinnedVersion;
}

function loadParser(): ParserWasm {
  parser ??= createRequire(import.meta.url)(
    join(process.cwd(), 'generated', 'parser', 'nodejs', 'sgp_parser_wasm.js'),
  ) as ParserWasm;
  return parser;
}

function unverified(row: {
  contractId: string;
  ledger: number;
  txHash: string;
  topics: string[];
  value: string;
  source: string;
}, reason: string): NormalizedGraphqlEvent {
  return {
    governor: 'unverified',
    topics: row.topics,
    ledger: row.ledger,
    txHash: row.txHash,
    contractId: row.contractId,
    payload: {
      rawTopics: row.topics,
      rawValue: row.value,
      source: row.source,
      reason,
    },
    decoding: 'UNVERIFIED',
  };
}

/**
 * Normalize through the pinned parser artifact. Any missing artifact, unknown
 * governor, malformed XDR, or unsupported event shape remains explicitly
 * unverified with the original payload and provenance intact.
 */
export function normalizeStoredEvent(row: {
  contractId: string;
  ledger: number;
  txHash: string;
  topics: string[];
  value: string;
  source: string;
}): NormalizedGraphqlEvent {
  try {
    const adapter = loadParser();
    const topicsJson = JSON.stringify(row.topics);
    if (!adapter.matches_event(row.contractId, row.ledger, row.txHash, topicsJson, row.value)) {
      return unverified(row, 'no pinned governor adapter matched this event');
    }
    const decoded = JSON.parse(
      adapter.normalize_event(row.contractId, row.ledger, row.txHash, topicsJson, row.value),
    ) as { governor: string; topics: string[]; ledger: number; tx_hash: string; contract_id: string; payload: unknown; decoding: 'verified' | 'unverified' };
    return {
      governor: decoded.governor,
      topics: decoded.topics,
      ledger: decoded.ledger,
      txHash: decoded.tx_hash,
      contractId: decoded.contract_id,
      payload: { normalized: decoded.payload, rawTopics: row.topics, rawValue: row.value, source: row.source },
      decoding: decoded.decoding === 'verified' ? 'VERIFIED' : 'UNVERIFIED',
    };
  } catch (error) {
    return unverified(row, `pinned parser normalization failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface Script3ProposalStateForDecode {
  proposal_id: number;
  title: string;
  description: string;
  creator: string;
  action: unknown;
  vote_start: number;
  vote_end: number;
}

/**
 * Decode a Script3 proposal into `DecodedProposal` through the pinned parser.
 * The state passed to the parser is reconstructed from a verified
 * `proposal_created` event; only `action` feeds the decoded calls, and every
 * risk classification comes from the parser's published rule table — this
 * module never assigns a risk tier itself.
 *
 * `risk_context_json` defaults to `{}` (no contextual rules fire) because the
 * indexer has no treasury/delegate configuration to inject.
 */
export function decodeScript3Proposal(
  state: Script3ProposalStateForDecode,
  riskContextJson = '{}',
): DecodedProposalJson {
  const parser = loadParser();
  const encoded = JSON.stringify({
    governor: 'script3',
    proposal_id: state.proposal_id,
    title: state.title,
    description: state.description,
    creator: state.creator,
    action: state.action,
    // Not projected and never served by the GraphQL `proposal` field; the
    // parser requires the enum, and `open` is the state `proposal_created`
    // itself implies. Nothing downstream reads it.
    status: 'open',
    executable: false,
    vote_start: state.vote_start,
    vote_end: state.vote_end,
    eta: 0,
  });
  return JSON.parse(parser.script3_decode_proposal(encoded, riskContextJson)) as DecodedProposalJson;
}

export interface DecodedEventRecord {
  parserVersion: string;
  governor: string;
  topics: string[];
  payload: Record<string, unknown>;
  decoding: 'VERIFIED' | 'UNVERIFIED';
}

export interface DecodeOptions {
  /**
   * Governor contracts to decode through the Script3 adapter bound to that
   * contract id, instead of the parser's default deployment. Replay passes the
   * governor recorded by the fixture's provenance; live ingestion passes
   * nothing, because the registry only knows the deployments it pins.
   */
  boundGovernors?: readonly string[];
}

/**
 * Decode through the Script3 adapter bound to `governorContractId`.
 *
 * Returns `undefined` when the pinned artifact is too old to expose the
 * binding, or when the event does not belong to that governor — the caller then
 * falls back to the default path, which keeps the row unverified. It never
 * guesses a shape.
 */
function normalizeWithBoundGovernor(
  row: Parameters<typeof normalizeStoredEvent>[0],
  governorContractId: string,
): NormalizedGraphqlEvent | undefined {
  const bound = loadParser().normalize_event_for_contract;
  if (bound === undefined) return undefined;
  if (row.contractId !== governorContractId) return undefined;
  try {
    const raw = bound(
      governorContractId,
      row.contractId,
      row.ledger,
      row.txHash,
      JSON.stringify(row.topics),
      row.value,
    );
    if (raw === undefined) return undefined;
    const decoded = JSON.parse(raw) as {
      governor: string;
      topics: string[];
      ledger: number;
      tx_hash: string;
      contract_id: string;
      payload: unknown;
      decoding: 'verified' | 'unverified';
    };
    return {
      governor: decoded.governor,
      topics: decoded.topics,
      ledger: decoded.ledger,
      txHash: decoded.tx_hash,
      contractId: decoded.contract_id,
      payload: { normalized: decoded.payload, rawTopics: row.topics, rawValue: row.value, source: row.source },
      decoding: decoded.decoding === 'verified' ? 'VERIFIED' : 'UNVERIFIED',
    };
  } catch {
    return undefined;
  }
}

export function decodeStoredEvent(
  row: Parameters<typeof normalizeStoredEvent>[0],
  options: DecodeOptions = {},
): DecodedEventRecord {
  const bound = options.boundGovernors?.find((id) => id === row.contractId);
  const normalized =
    (bound === undefined ? undefined : normalizeWithBoundGovernor(row, bound)) ??
    normalizeStoredEvent(row);
  return {
    parserVersion: parserVersion(),
    governor: normalized.governor,
    topics: normalized.topics,
    payload: normalized.payload,
    decoding: normalized.decoding,
  };
}

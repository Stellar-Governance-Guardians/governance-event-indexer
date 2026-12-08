import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServerAdapter } from '@whatwg-node/server';
import { createSchema, createYoga } from 'graphql-yoga';
import { GraphQLError, GraphQLScalarType, Kind, type GraphQLSchema } from 'graphql';
import { sql, type Kysely } from 'kysely';
import type { Database, ProposalState } from '../db/index.js';
import { hasOpenGaps } from '../ingest/store.js';
import type { HealthResult, SorobanRpcClient } from '../rpc/client.js';

const JSONScalar = new GraphQLScalarType({
  name: 'JSON',
  serialize: (value: unknown) => value,
  parseValue: (value: unknown) => value,
  parseLiteral: (node) => {
    if (node.kind === Kind.STRING || node.kind === Kind.BOOLEAN) return node.value;
    if (node.kind === Kind.INT || node.kind === Kind.FLOAT) return Number(node.value);
    if (node.kind === Kind.NULL) return null;
    throw new GraphQLError('JSON input must be a scalar value');
  },
});

/** Short-lived cache around the RPC health call. See `createHealthCache`. */
export interface HealthSource {
  get(): Promise<HealthResult>;
}

export interface GraphqlContext {
  db: Kysely<Database>;
  rpc: SorobanRpcClient;
  /** Cached health reads; `/graphql` and `/health` must not hit the RPC per request. */
  health: HealthSource;
}

function failUnavailable(field: string): never {
  throw new GraphQLError(`${field} is unavailable: decoded governance tables are not populated yet`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RISK_TIERS = new Set(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNVERIFIED']);

const PROPOSAL_STATES: readonly ProposalState[] = [
  'OPEN',
  'SUCCESSFUL',
  'DEFEATED',
  'EXPIRED',
  'EXECUTED',
  'CANCELED',
  'UNVERIFIED',
];

/**
 * Map one parser `DecodedCall` (snake_case, `matched_rule`) onto the vendored
 * SDL's `DecodedCall` (camelCase, enum tier). Fail loud on an unknown tier:
 * a new parser tier must be published in the SDL, never silently downgraded.
 */
function toGraphqlCall(value: unknown) {
  if (!isRecord(value)) throw new GraphQLError('proposals.calls contains a non-object entry');
  const { contract_id: contractId, function_name: functionName, arguments: args, decoding } = value;
  if (typeof contractId !== 'string' || typeof functionName !== 'string') {
    throw new GraphQLError('proposals.calls entry is missing contract_id or function_name');
  }
  if (decoding !== 'verified' && decoding !== 'unverified') {
    throw new GraphQLError('proposals.calls entry has an unknown decoding status');
  }
  const risk = value['risk'];
  if (!isRecord(risk)) throw new GraphQLError('proposals.calls entry is missing its risk classification');
  const tier = risk['tier'];
  if (typeof tier !== 'string' || !RISK_TIERS.has(tier.toUpperCase())) {
    throw new GraphQLError(`proposals.calls entry has an unknown risk tier: ${JSON.stringify(tier)}`);
  }
  if (typeof risk['matched_rule'] !== 'string' || typeof risk['verified'] !== 'boolean') {
    throw new GraphQLError('proposals.calls entry has an incomplete risk classification');
  }
  // `arguments` is non-null in the SDL. A missing value is a corrupt projection,
  // not an empty call — fail loudly rather than serving a null that graphql-js
  // would only report as a generic non-null violation.
  if (args === undefined) {
    throw new GraphQLError('proposals.calls entry has no arguments value');
  }
  return {
    contractId,
    functionName,
    arguments: args,
    decoding: decoding === 'verified' ? 'VERIFIED' : 'UNVERIFIED',
    risk: {
      tier: tier.toUpperCase(),
      matchedRule: risk['matched_rule'],
      verified: risk['verified'],
    },
  };
}

/** Risk flags for a proposal: the union of its calls' classifications, deduplicated. */
function riskFlagsOf(calls: readonly unknown[]) {
  const seen = new Map<string, { tier: string; matchedRule: string; verified: boolean }>();
  for (const call of calls) {
    const mapped = toGraphqlCall(call);
    const key = `${mapped.risk.tier}|${mapped.risk.matchedRule}`;
    if (!seen.has(key)) {
      seen.set(key, {
        tier: mapped.risk.tier,
        matchedRule: mapped.risk.matchedRule,
        verified: mapped.risk.verified,
      });
    }
  }
  return [...seen.values()];
}

interface VoteRow {
  voter: string;
  support: string;
  amount: string;
  ledger: number;
  tx_hash: string;
  source: string;
  decoding: 'VERIFIED' | 'UNVERIFIED';
}

/**
 * Tally = the arithmetic sum of the proposal's verified votes, per support.
 *
 * There is no chain read in the indexer, so the source is EVENT_SUM and it is
 * only `verified` when every contributing vote decoded as VERIFIED. A tally
 * is never synthesized: with no votes the counts are '0' and the source says
 * EVENT_SUM, which the caller can distinguish from a captured chain read.
 */
function tallyOf(votes: readonly VoteRow[]) {
  let against = 0n;
  let forVotes = 0n;
  let abstain = 0n;
  let allVerified = true;
  for (const vote of votes) {
    if (vote.decoding !== 'VERIFIED') {
      allVerified = false;
      continue;
    }
    const amount = BigInt(vote.amount);
    if (vote.support === 'AGAINST') against += amount;
    else if (vote.support === 'FOR') forVotes += amount;
    else if (vote.support === 'ABSTAIN') abstain += amount;
    else allVerified = false;
  }
  return {
    against: against.toString(),
    for: forVotes.toString(),
    abstain: abstain.toString(),
    source: 'EVENT_SUM' as const,
    verified: allVerified,
  };
}

function toGraphqlVote(row: VoteRow) {
  return {
    voter: row.voter,
    support: row.support,
    amount: row.amount,
    ledger: row.ledger,
    txHash: row.tx_hash,
    source: row.source,
    decoding: row.decoding,
  };
}

/** Map a `proposals` row onto the SDL's `DecodedProposal`. */
function toGraphqlProposal(
  row: {
    governor: string;
    proposal_id: string;
    proposer: string | null;
    title: string | null;
    description: string | null;
    state: string;
    created_ledger: number;
    vote_start: number | null;
    vote_end: number | null;
    calls: unknown;
    decoding: 'VERIFIED' | 'UNVERIFIED';
  },
  votes: readonly VoteRow[],
) {
  if (!Array.isArray(row.calls)) {
    throw new GraphQLError('proposals.calls is not a JSON array');
  }
  return {
    governor: row.governor,
    proposalId: row.proposal_id,
    proposer: row.proposer,
    calls: row.calls.map(toGraphqlCall),
    decoding: row.decoding,
    title: row.title,
    description: row.description,
    state: row.state,
    createdLedger: row.created_ledger,
    voteStart: row.vote_start,
    voteEnd: row.vote_end,
    tally: votes.length === 0 ? null : tallyOf(votes),
    votes: votes.map(toGraphqlVote),
    riskFlags: riskFlagsOf(row.calls),
  };
}

function toGraphqlProposalSummary(row: {
  governor: string;
  contract_id: string;
  proposal_id: string;
  title: string | null;
  state: string;
  created_ledger: number;
  calls: unknown;
  decoding: 'VERIFIED' | 'UNVERIFIED';
}) {
  if (!Array.isArray(row.calls)) {
    throw new GraphQLError('proposals.calls is not a JSON array');
  }
  return {
    governor: row.governor,
    governorContract: row.contract_id,
    proposalId: row.proposal_id,
    title: row.title,
    state: row.state,
    createdLedger: row.created_ledger,
    decoding: row.decoding,
    tally: null,
    riskFlags: riskFlagsOf(row.calls),
  };
}

/** Keyset cursor for the proposals list: (created_ledger, contract_id, proposal_id). */
type ProposalCursor = { ledger: number; contractId: string; proposalId: string };

function encodeProposalCursor(c: ProposalCursor): string {
  return Buffer.from(JSON.stringify([c.ledger, c.contractId, c.proposalId]), 'utf8').toString(
    'base64url',
  );
}

function parseProposalCursor(after: string | null | undefined): ProposalCursor | undefined {
  if (after === null || after === undefined || after === '') return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
  } catch {
    throw new GraphQLError('after is not a valid proposal cursor');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length !== 3 ||
    typeof decoded[0] !== 'number' ||
    !Number.isSafeInteger(decoded[0]) ||
    decoded[0] < 0 ||
    typeof decoded[1] !== 'string' ||
    decoded[1] === '' ||
    typeof decoded[2] !== 'string' ||
    decoded[2] === ''
  ) {
    throw new GraphQLError('after is not a valid proposal cursor');
  }
  return { ledger: decoded[0], contractId: decoded[1], proposalId: decoded[2] };
}

/** The stable key a keyset cursor is built from. Ordering matches the index. */
export interface EventCursor {
  ledger: number;
  txHash: string;
  opIndex: number;
  eventIndex: number;
}

/**
 * Keyset cursors, not LIMIT/OFFSET: concurrent ingestion inserts rows *behind*
 * the reader, and an offset would then repeat or skip rows. The cursor encodes
 * the last returned key exactly, so a page is always "strictly after this key".
 */
export function encodeCursor(cursor: EventCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.ledger, cursor.txHash, cursor.opIndex, cursor.eventIndex]),
    'utf8',
  ).toString('base64url');
}

export function parseCursor(after: string | null | undefined): EventCursor | undefined {
  if (after === null || after === undefined || after === '') return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
  } catch {
    throw new GraphQLError('after is not a valid event cursor');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length !== 4 ||
    typeof decoded[0] !== 'number' ||
    !Number.isSafeInteger(decoded[0]) ||
    decoded[0] < 0 ||
    typeof decoded[1] !== 'string' ||
    decoded[1] === '' ||
    typeof decoded[2] !== 'number' ||
    !Number.isSafeInteger(decoded[2]) ||
    decoded[2] < 0 ||
    typeof decoded[3] !== 'number' ||
    !Number.isSafeInteger(decoded[3]) ||
    decoded[3] < 0
  ) {
    throw new GraphQLError('after is not a valid event cursor');
  }
  return { ledger: decoded[0], txHash: decoded[1], opIndex: decoded[2], eventIndex: decoded[3] };
}

function jsonTopics(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new GraphQLError('raw_events.topics is not a JSON array of strings');
  }
  return value;
}

function missingDecodedEvent(row: {
  contract_id: string;
  ledger: number;
  tx_hash: string;
  topics: unknown;
  value: string;
  source: string;
}) {
  const topics = jsonTopics(row.topics);
  return {
    governor: 'unverified', topics, ledger: row.ledger, txHash: row.tx_hash,
    contractId: row.contract_id,
    payload: { rawTopics: topics, rawValue: row.value, source: row.source, reason: 'decode record missing' },
    decoding: 'UNVERIFIED' as const,
  };
}

interface DelegateSeed {
  address: string;
  votesCast: number;
  lastVoteLedger: number;
}

/**
 * Delegate metrics as raw counts plus a published denominator.
 *
 * - votesCast: verified `vote_cast` rows for this address.
 * - proposalsEligible: proposals in the same governor(s) that already existed
 *   at this delegate's last observed vote ledger. That is the observed
 *   participation window, not a claim about snapshot voting power.
 * - participationRatio: votesCast / proposalsEligible, null when the
 *   denominator is zero (never 0/0 reported as 0).
 * - delegatedPower: 'unverified'. The indexer does not read the votes
 *   contract, so it has no checkpointed power to report. It is a literal, not
 *   a zero or a guess, and the published formula page says why.
 */
async function delegateMetricsFor(db: Kysely<Database>, seeds: readonly DelegateSeed[]) {
  if (seeds.length === 0) return [];
  const addresses = seeds.map((s) => s.address);
  const voterContracts = await db
    .selectFrom('votes')
    .select(['voter', 'contract_id'])
    .distinct()
    .where('voter', 'in', addresses)
    .execute();
  const contracts = [...new Set(voterContracts.map((r) => r.contract_id))];
  const proposals =
    contracts.length === 0
      ? []
      : await db
          .selectFrom('proposals')
          .select(['contract_id', 'proposal_id', 'created_ledger'])
          .where('contract_id', 'in', contracts)
          .execute();

  return seeds.map((seed) => {
    const own = new Set(
      voterContracts.filter((r) => r.voter === seed.address).map((r) => r.contract_id),
    );
    const eligible = new Set(
      proposals
        .filter((p) => own.has(p.contract_id) && p.created_ledger <= seed.lastVoteLedger)
        .map((p) => `${p.contract_id}:${p.proposal_id}`),
    ).size;
    return {
      delegate: seed.address,
      votesCast: seed.votesCast,
      proposalsEligible: eligible,
      participationRatio: eligible > 0 ? seed.votesCast / eligible : null,
      delegatedPower: 'unverified',
    };
  });
}

export function buildGraphqlSchema(typeDefs: string): GraphQLSchema {
  return createSchema<GraphqlContext>({
    typeDefs,
    resolvers: {
      JSON: JSONScalar,
      Query: {
        events: async (
          _root: unknown,
          args: {
            contractId?: string | null;
            fromLedger?: number | null;
            toLedger?: number | null;
            first?: number | null;
            after?: string | null;
          },
          context: GraphqlContext,
        ) => {
          const first = args.first ?? 50;
          if (!Number.isSafeInteger(first) || first < 1 || first > 100) {
            throw new GraphQLError('first must be an integer between 1 and 100');
          }
          const after = parseCursor(args.after);
          let query = context.db.selectFrom('raw_events').leftJoin('decoded_events', (join) => join
            .onRef('decoded_events.ledger', '=', 'raw_events.ledger')
            .onRef('decoded_events.tx_hash', '=', 'raw_events.tx_hash')
            .onRef('decoded_events.op_index', '=', 'raw_events.op_index')
            .onRef('decoded_events.event_index', '=', 'raw_events.event_index'))
            .selectAll('raw_events').select([
              'decoded_events.governor as decoded_governor', 'decoded_events.topics as decoded_topics',
              'decoded_events.payload as decoded_payload', 'decoded_events.decoding',
            ])
            .orderBy('raw_events.ledger')
            .orderBy('raw_events.tx_hash')
            .orderBy('raw_events.op_index')
            .orderBy('raw_events.event_index')
            .limit(first + 1);
          if (after !== undefined) {
            // Row-value comparison over the full primary key; the index is
            // built on exactly this tuple order.
            query = query.where(sql<boolean>`(raw_events.ledger, raw_events.tx_hash, raw_events.op_index, raw_events.event_index)
              > (${after.ledger}, ${after.txHash}, ${after.opIndex}, ${after.eventIndex})`);
          }
          if (args.contractId !== null && args.contractId !== undefined) query = query.where('raw_events.contract_id', '=', args.contractId);
          if (args.fromLedger !== null && args.fromLedger !== undefined) query = query.where('raw_events.ledger', '>=', args.fromLedger);
          if (args.toLedger !== null && args.toLedger !== undefined) query = query.where('raw_events.ledger', '<=', args.toLedger);
          const rows = await query.execute();
          const hasNextPage = rows.length > first;
          const page = rows.slice(0, first);
          return {
            edges: page.map((row) => ({
              cursor: encodeCursor({
                ledger: row.ledger,
                txHash: row.tx_hash,
                opIndex: row.op_index,
                eventIndex: row.event_index,
              }),
              node: row.decoded_governor === null || row.decoded_governor === undefined
                ? missingDecodedEvent(row)
                : { governor: row.decoded_governor, topics: jsonTopics(row.decoded_topics), ledger: row.ledger,
                    txHash: row.tx_hash, contractId: row.contract_id, payload: row.decoded_payload,
                    decoding: row.decoding },
            })),
            pageInfo: {
              hasNextPage,
              endCursor: page.length === 0
                ? null
                : encodeCursor({
                    ledger: page[page.length - 1]!.ledger,
                    txHash: page[page.length - 1]!.tx_hash,
                    opIndex: page[page.length - 1]!.op_index,
                    eventIndex: page[page.length - 1]!.event_index,
                  }),
            },
          };
        },
        proposal: async (
          _root: unknown,
          args: { proposalId: string; governorContract: string },
          context: GraphqlContext,
        ) => {
          // Identity is (contract, id): the same numeric id exists on every
          // governor, so neither argument is optional. An indexed proposal that
          // does not exist returns null; it is never synthesized from events.
          const row = await context.db
            .selectFrom('proposals')
            .select([
              'governor',
              'proposal_id',
              'proposer',
              'title',
              'description',
              'state',
              'created_ledger',
              'vote_start',
              'vote_end',
              'calls',
              'decoding',
            ])
            .where('contract_id', '=', args.governorContract)
            .where('proposal_id', '=', args.proposalId)
            .executeTakeFirst();
          if (row === undefined) return null;
          const votes = await context.db
            .selectFrom('votes')
            .select(['voter', 'support', 'amount', 'ledger', 'tx_hash', 'source', 'decoding'])
            .where('contract_id', '=', args.governorContract)
            .where('proposal_id', '=', args.proposalId)
            .orderBy('ledger')
            .orderBy('voter')
            .execute();
          return toGraphqlProposal(row, votes);
        },
        proposals: async (
          _root: unknown,
          args: {
            governorContract?: string | null;
            state?: string | null;
            first?: number | null;
            after?: string | null;
          },
          context: GraphqlContext,
        ) => {
          const first = args.first ?? 50;
          if (!Number.isSafeInteger(first) || first < 1 || first > 100) {
            throw new GraphQLError('first must be an integer between 1 and 100');
          }
          const after = parseProposalCursor(args.after);
          let query = context.db
            .selectFrom('proposals')
            .select([
              'governor',
              'contract_id',
              'proposal_id',
              'title',
              'state',
              'created_ledger',
              'calls',
              'decoding',
            ])
            .orderBy('created_ledger', 'desc')
            .orderBy('contract_id')
            .orderBy('proposal_id')
            .limit(first + 1);
          if (after !== undefined) {
            query = query.where(
              sql<boolean>`(proposals.created_ledger, proposals.contract_id, proposals.proposal_id) < (${after.ledger}, ${after.contractId}, ${after.proposalId})`,
            );
          }
          if (args.governorContract !== null && args.governorContract !== undefined) {
            query = query.where('contract_id', '=', args.governorContract);
          }
          if (args.state !== null && args.state !== undefined) {
            const state = args.state.toUpperCase();
            if (!PROPOSAL_STATES.includes(state as ProposalState)) {
              throw new GraphQLError(`unknown proposal state: ${args.state}`);
            }
            query = query.where('state', '=', state as ProposalState);
          }
          const rows = await query.execute();
          const hasNextPage = rows.length > first;
          const page = rows.slice(0, first);
          const last = page[page.length - 1];
          return {
            edges: page.map((row) => ({
              cursor: encodeProposalCursor({
                ledger: row.created_ledger,
                contractId: row.contract_id,
                proposalId: row.proposal_id,
              }),
              node: toGraphqlProposalSummary(row),
            })),
            pageInfo: {
              hasNextPage,
              endCursor: last === undefined
                ? null
                : encodeProposalCursor({
                    ledger: last.created_ledger,
                    contractId: last.contract_id,
                    proposalId: last.proposal_id,
                  }),
            },
          };
        },
        delegates: async (
          _root: unknown,
          args: { first?: number | null; after?: string | null },
          context: GraphqlContext,
        ) => {
          const first = args.first ?? 50;
          if (!Number.isSafeInteger(first) || first < 1 || first > 100) {
            throw new GraphQLError('first must be an integer between 1 and 100');
          }
          const after = args.after ?? undefined;
          if (after !== undefined && after !== '') {
            // Delegates are ordered by address, so the cursor is the address itself.
            let decoded: unknown;
            try {
              decoded = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
            } catch {
              throw new GraphQLError('after is not a valid delegate cursor');
            }
            if (typeof decoded !== 'string' || decoded === '') {
              throw new GraphQLError('after is not a valid delegate cursor');
            }
          }
          const cursorAddress =
            after === undefined || after === ''
              ? undefined
              : (JSON.parse(Buffer.from(after, 'base64url').toString('utf8')) as string);
          let query = context.db
            .selectFrom('votes')
            .select(({ fn }) => [
              'voter',
              fn.countAll<number>().as('votes_cast'),
              fn.max('ledger').as('last_vote_ledger'),
            ])
            .groupBy('voter')
            .orderBy('voter')
            .limit(first + 1);
          if (cursorAddress !== undefined) query = query.where('voter', '>', cursorAddress);
          const rows = await query.execute();
          const hasNextPage = rows.length > first;
          const page = rows.slice(0, first);
          const metrics = await delegateMetricsFor(
            context.db,
            page.map((row) => ({
              address: row.voter,
              votesCast: Number(row.votes_cast),
              lastVoteLedger: Number(row.last_vote_ledger ?? 0),
            })),
          );
          const last = page[page.length - 1];
          return {
            edges: metrics.map((node, index) => ({
              cursor: Buffer.from(JSON.stringify(page[index]!.voter), 'utf8').toString('base64url'),
              node,
            })),
            pageInfo: {
              hasNextPage,
              endCursor: last === undefined
                ? null
                : Buffer.from(JSON.stringify(last.voter), 'utf8').toString('base64url'),
            },
          };
        },
        executionImpact: () => failUnavailable('executionImpact'),
        delegateMetrics: async (
          _root: unknown,
          args: { delegate: string },
          context: GraphqlContext,
        ) => {
          const row = await context.db
            .selectFrom('votes')
            .select(({ fn }) => [
              fn.countAll<number>().as('votes_cast'),
              fn.max('ledger').as('last_vote_ledger'),
            ])
            .where('voter', '=', args.delegate)
            .executeTakeFirst();
          const [metrics] = await delegateMetricsFor(context.db, [
            {
              address: args.delegate,
              votesCast: Number(row?.votes_cast ?? 0),
              lastVoteLedger: Number(row?.last_vote_ledger ?? 0),
            },
          ]);
          if (metrics === undefined) {
            throw new GraphQLError('delegateMetrics produced no value');
          }
          return metrics;
        },
        indexerHealth: async (_root: unknown, _args: unknown, context: GraphqlContext) => {
          const health = await context.health.get();
          const cursor = await context.db.selectFrom('ingest_cursors').select(({ fn }) => fn.max('last_ledger').as('cursor')).executeTakeFirst();
          const cursorLedger = cursor?.cursor === null || cursor?.cursor === undefined ? 0 : Number(cursor.cursor);
          const gap = await hasOpenGaps(context.db);
          return {
            cursorLedger,
            latestLedger: health.latestLedger,
            oldestLedger: health.oldestLedger,
            ledgerRetentionWindow: health.ledgerRetentionWindow,
            lagLedgers: Math.max(0, health.latestLedger - cursorLedger),
            healthy: health.status === 'healthy' && !gap,
          };
        },
      },
    },
  });
}

export function createGraphqlHttpServer(context: GraphqlContext, typeDefs: string): ReturnType<typeof createServer> {
  const yoga = createYoga<GraphqlContext>({
    schema: buildGraphqlSchema(typeDefs),
    graphqlEndpoint: '/graphql',
    // Deliberate: unexpected failures are masked with a stable code, while
    // every intentional failure below is a GraphQLError and passes through
    // unmasked (see docs/deploy.md, "Error responses").
    maskedErrors: {
      // Yoga wraps a resolver failure in a located GraphQLError, so the
      // client-safe error is the one the resolver actually threw. Testing
      // only the outer object masked every intentional failure in practice.
      maskError: (error: unknown, message: string) => {
        const candidate =
          error instanceof Error && 'originalError' in error
            ? (error as { originalError?: unknown }).originalError ?? error
            : error;
        if (candidate instanceof GraphQLError) return candidate;
        return new GraphQLError(message, {
          extensions: { code: 'INTERNAL_SERVER_ERROR', unexpected: true },
          originalError: candidate instanceof Error ? candidate : undefined,
        });
      },
    },
    cors: false,
    healthCheckEndpoint: '/health',
  });
  return createServer(createServerAdapter(yoga).requestListener);
}

export function loadSchema(path = `${process.cwd()}/schema/governance-v1.graphql`): string {
  return readFileSync(path, 'utf8');
}

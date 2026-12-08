import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { withDatabase, type Database } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { buildGraphqlSchema, loadSchema } from '../../src/graphql/server.js';
import type { RawEventRow } from '../../src/ingest/normalize.js';
import { persistProposals, persistProposalStates, persistVotes } from '../../src/ingest/store.js';
import type { DecodedEventRecord } from '../../src/parser/wasm.js';
import { createHealthCache } from '../../src/rpc/health-cache.js';
import { withTempDatabase } from './helpers/db.js';

const schema = buildGraphqlSchema(loadSchema());
const GOVERNOR = 'CCKGJBCBBYNWCMSBPV67DFIG3OL72RLDKNGHWJQCR5NASAUHOQRNLEDX';
const TREASURY = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const ALICE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const BOB = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const CAROL = 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

function rawRow(overrides: Partial<RawEventRow>): RawEventRow {
  return {
    ledger: 5_035_906,
    tx_hash: '34dd7cef8df6234f381563fff88b27a1163557f344f39832ff0e9901711215e3',
    op_index: 1,
    event_index: 0,
    contract_id: GOVERNOR,
    event_type: 'contract',
    ledger_closed_at: new Date('2026-10-05T12:25:17Z'),
    topics: ['AAAADwAAAAl2b3RlX2Nhc3Q='],
    value: 'AAAAEQ==',
    in_successful_contract_call: true,
    rpc_event_id: '0000000000000000000-0000000000',
    source: 'live',
    ...overrides,
  };
}

function createdDecoded(proposalId = 7): DecodedEventRecord {
  return {
    parserVersion: '0.1.0-alpha.2',
    governor: 'script3',
    topics: ['proposal_created'],
    payload: {
      normalized: {
        proposal_id: proposalId,
        proposer: ALICE,
        title: 'Fund parser audit',
        description: 'Pay the auditor',
        action: {
          variant: 'calldata',
          contract_id: TREASURY,
          function: 'transfer',
          args: [ALICE, TREASURY, '1000'],
          auths: [],
          amount_index: 2,
        },
        vote_start: 100,
        vote_end: 200,
      },
      rawTopics: ['proposal_created'],
      rawValue: 'AAAAEQ==',
      source: 'live',
    },
    decoding: 'VERIFIED',
  };
}

function voteDecoded(voter: string, support: number, amount: string, proposalId = 7): DecodedEventRecord {
  return {
    parserVersion: '0.1.0-alpha.2',
    governor: 'script3',
    topics: ['vote_cast'],
    payload: {
      normalized: { proposal_id: proposalId, voter, support, amount },
      rawTopics: ['vote_cast'],
      rawValue: 'AAAAEQ==',
      source: 'live',
    },
    decoding: 'VERIFIED',
  };
}

function closedDecoded(status: string, proposalId = 7): DecodedEventRecord {
  return {
    parserVersion: '0.1.0-alpha.2',
    governor: 'script3',
    topics: ['proposal_voting_closed'],
    payload: {
      normalized: { proposal_id: proposalId, status, eta: 300, final_votes: { against: '40', for: '100', abstain: '5' } },
      rawTopics: ['proposal_voting_closed'],
      rawValue: 'AAAAEQ==',
      source: 'live',
    },
    decoding: 'VERIFIED',
  };
}

function context(db: Kysely<Database>) {
  const rpc = {
    getHealth: async () => ({
      status: 'healthy' as const,
      latestLedger: 6_000_000,
      oldestLedger: 5_900_000,
      ledgerRetentionWindow: 120_960,
    }),
    getEvents: async () => {
      throw new Error('resolvers must not call getEvents');
    },
  };
  return { db, rpc, health: createHealthCache(rpc, 0) };
}

async function withMigratedDb<T>(fn: (db: Kysely<Database>) => Promise<T>): Promise<T> {
  return withTempDatabase((url) =>
    withDatabase(url, async (db) => {
      await runMigrations(db);
      return fn(db);
    }),
  );
}

const PROPOSAL_DETAIL = `query Proposal($id: String!, $governor: String!) {
  proposal(proposalId: $id, governorContract: $governor) {
    title description state createdLedger voteStart voteEnd decoding
    tally { against for abstain source verified }
    votes { voter support amount ledger txHash source decoding }
    riskFlags { tier matchedRule verified }
  }
}`;

const PROPOSALS = `query Proposals($governor: String) {
  proposals(governorContract: $governor, first: 10) {
    edges { cursor node { governor governorContract proposalId title state createdLedger decoding tally { source } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

const DELEGATE = `query Delegate($address: String!) {
  delegateMetrics(delegate: $address) {
    delegate votesCast proposalsEligible participationRatio delegatedPower
  }
}`;

const DELEGATES = `query Delegates {
  delegates(first: 10) {
    edges { cursor node { delegate votesCast proposalsEligible participationRatio delegatedPower } }
    pageInfo { hasNextPage endCursor }
  }
}`;

describe('vote projection, tally and delegate metrics', () => {
  it('projects verified votes and sums them into a tally per support', async () => {
    await withMigratedDb(async (db) => {
      const created = { raw: rawRow({ event_index: 0 }), decoded: createdDecoded() };
      expect(await persistProposals(db, [created])).toBe(1);

      const votes = [
        { raw: rawRow({ ledger: 5_035_910, event_index: 1 }), decoded: voteDecoded(ALICE, 1, '100') },
        { raw: rawRow({ ledger: 5_035_911, event_index: 2 }), decoded: voteDecoded(BOB, 0, '40') },
        { raw: rawRow({ ledger: 5_035_912, event_index: 3 }), decoded: voteDecoded(CAROL, 2, '5') },
      ];
      expect(await persistVotes(db, votes)).toBe(3);
      // Re-persisting the same events is idempotent.
      expect(await persistVotes(db, votes)).toBe(3);

      const result = await graphql({
        schema,
        source: PROPOSAL_DETAIL,
        contextValue: context(db),
        variableValues: { id: '7', governor: GOVERNOR },
      });
      expect(result.errors).toBeUndefined();
      const proposal = result.data?.proposal as Record<string, unknown>;
      expect(proposal['title']).toBe('Fund parser audit');
      expect(proposal['state']).toBe('UNVERIFIED');
      expect(proposal['voteStart']).toBe(100);
      expect(proposal['tally']).toEqual({
        against: '40',
        for: '100',
        abstain: '5',
        source: 'EVENT_SUM',
        verified: true,
      });
      expect(proposal['votes']).toHaveLength(3);
      expect((proposal['votes'] as { support: string }[]).map((v) => v.support)).toEqual([
        'FOR',
        'AGAINST',
        'ABSTAIN',
      ]);
      expect(proposal['riskFlags']).toEqual([
        { tier: 'LOW', matchedRule: 'no contextual rule fired', verified: false },
      ]);
    });
  });

  it('keeps an unmappable support code out of the sums and marks the tally unverified', async () => {
    await withMigratedDb(async (db) => {
      await persistProposals(db, [{ raw: rawRow({ event_index: 0 }), decoded: createdDecoded() }]);
      await persistVotes(db, [
        { raw: rawRow({ ledger: 5_035_910, event_index: 1 }), decoded: voteDecoded(ALICE, 1, '100') },
        { raw: rawRow({ ledger: 5_035_911, event_index: 2 }), decoded: voteDecoded(BOB, 99, '40') },
      ]);

      const result = await graphql({
        schema,
        source: PROPOSAL_DETAIL,
        contextValue: context(db),
        variableValues: { id: '7', governor: GOVERNOR },
      });
      expect(result.errors).toBeUndefined();
      const proposal = result.data?.proposal as Record<string, unknown>;
      expect(proposal['tally']).toEqual({
        against: '0',
        for: '100',
        abstain: '0',
        source: 'EVENT_SUM',
        verified: false,
      });
      expect((proposal['votes'] as { support: string }[]).map((v) => v.support)).toEqual([
        'FOR',
        'UNVERIFIED',
      ]);
    });
  });

  it('applies a lifecycle event to the proposal state and lists it newest first', async () => {
    await withMigratedDb(async (db) => {
      await persistProposals(db, [{ raw: rawRow({ event_index: 0 }), decoded: createdDecoded() }]);
      await persistProposalStates(db, [
        {
          raw: rawRow({ ledger: 5_035_930, event_index: 9 }),
          decoded: closedDecoded('successful'),
        },
      ]);

      const result = await graphql({
        schema,
        source: PROPOSALS,
        contextValue: context(db),
        variableValues: { governor: GOVERNOR },
      });
      expect(result.errors).toBeUndefined();
      const connection = result.data?.proposals as {
        edges: { node: { proposalId: string; state: string; title: string } }[];
        pageInfo: { hasNextPage: boolean };
      };
      expect(connection.edges).toHaveLength(1);
      expect(connection.edges[0]!.node).toMatchObject({
        governorContract: GOVERNOR,
        proposalId: '7',
        title: 'Fund parser audit',
        state: 'SUCCESSFUL',
      });
      expect(connection.pageInfo.hasNextPage).toBe(false);
    });
  });

  it('counts a delegate’s verified votes and exposes the published denominator', async () => {
    await withMigratedDb(async (db) => {
      await persistProposals(db, [{ raw: rawRow({ event_index: 0 }), decoded: createdDecoded() }]);
      await persistVotes(db, [
        { raw: rawRow({ ledger: 5_035_910, event_index: 1 }), decoded: voteDecoded(ALICE, 1, '100') },
        { raw: rawRow({ ledger: 5_035_911, event_index: 2 }), decoded: voteDecoded(BOB, 0, '40') },
      ]);

      const one = await graphql({
        schema,
        source: DELEGATE,
        contextValue: context(db),
        variableValues: { address: ALICE },
      });
      expect(one.errors).toBeUndefined();
      expect(one.data?.delegateMetrics).toEqual({
        delegate: ALICE,
        votesCast: 1,
        proposalsEligible: 1,
        participationRatio: 1,
        delegatedPower: 'unverified',
      });

      const list = await graphql({ schema, source: DELEGATES, contextValue: context(db) });
      expect(list.errors).toBeUndefined();
      const connection = list.data?.delegates as {
        edges: { node: { delegate: string; votesCast: number } }[];
      };
      expect(connection.edges.map((e) => e.node.delegate)).toEqual([ALICE, BOB]);
      expect(connection.edges.map((e) => e.node.votesCast)).toEqual([1, 1]);
    });
  });

  it('returns null for a proposal that was never projected instead of synthesizing one', async () => {
    await withMigratedDb(async (db) => {
      const result = await graphql({
        schema,
        source: PROPOSAL_DETAIL,
        contextValue: context(db),
        variableValues: { id: '404', governor: GOVERNOR },
      });
      expect(result.errors).toBeUndefined();
      expect(result.data?.proposal).toBeNull();
    });
  });
});

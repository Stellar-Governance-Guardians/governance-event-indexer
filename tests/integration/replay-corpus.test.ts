/**
 * The committed corpus, end to end: `getEvents` bytes captured on testnet →
 * the pinned parser (`normalize_event_for_contract`) → Postgres → GraphQL.
 *
 * Every other test in this repo starts from a decode record built inline. This
 * one starts from raw RPC bytes copied verbatim from the parser repo, so it
 * fails if the vendored artifact stops decoding the governor the bytes came
 * from — the gap that made "VERIFIED in a database" an unproven claim.
 *
 * The governor is a second deployment of the seeded Script3 source. It is not
 * in `deployments.json`, so the test binds it explicitly with `--governor`'s
 * equivalent: replay never infers which adapter owns an id it does not pin.
 */

import { join } from 'node:path';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { withDatabase, type Database } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { buildGraphqlSchema, loadSchema } from '../../src/graphql/server.js';
import { loadRegistry } from '../../src/registry/index.js';
import { replayFixtureDir } from '../../src/replay/run.js';
import { createHealthCache } from '../../src/rpc/health-cache.js';
import { withTempDatabase } from './helpers/db.js';

const schema = buildGraphqlSchema(loadSchema());

/** `script3Governor` deployed by the seed-v3 capture at ledger 6091153. */
const SEED_V3_GOVERNOR = 'CAH7DDNS6BH5TI7ENGCXA54ONVQAI3DDF3JYPQLBHEAAVK34VQEQNBSI';
const CORPUS_DIR = join(process.cwd(), 'tests/fixtures/replay/seed-v3');

const PROPOSALS = `query Proposals($governor: String!) {
  proposals(governorContract: $governor, first: 20) {
    edges {
      node {
        governor proposalId title state decoding createdLedger
        tally { against for abstain source verified }
      }
    }
  }
}`;

const PROPOSAL_DETAIL = `query Proposal($id: String!, $governor: String!) {
  proposal(proposalId: $id, governorContract: $governor) {
    tally { against for abstain source verified }
    votes { voter support amount }
  }
}`;

function context(db: Kysely<Database>) {
  const rpc = {
    getHealth: async () => ({
      status: 'healthy' as const,
      latestLedger: 6_100_000,
      oldestLedger: 6_000_000,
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

describe('replaying the committed seed-v3 corpus', () => {
  it('projects verified proposals and votes from the captured bytes', async () => {
    await withMigratedDb(async (db) => {
      const outcomes = await replayFixtureDir(db, CORPUS_DIR, loadRegistry(), {
        boundGovernors: [SEED_V3_GOVERNOR],
      });

      const events = outcomes.reduce((n, o) => n + o.events, 0);
      const inserted = outcomes.reduce((n, o) => n + o.inserted, 0);
      expect(events).toBe(17);
      expect(inserted).toBe(17);
      // Nothing outside the bound governor was stored, because the corpus file
      // carries only that governor's events.
      for (const outcome of outcomes) expect(outcome.skippedUnregistered).toEqual([]);

      // The projection is the product: six proposals created, eleven votes cast.
      const rows = await db
        .selectFrom('proposals')
        .select(['proposal_id', 'governor', 'title', 'decoding'])
        .where('contract_id', '=', SEED_V3_GOVERNOR)
        .orderBy('proposal_id')
        .execute();
      expect(rows).toHaveLength(6);
      // Every row came from a verified decode, not from a fallback.
      for (const row of rows) {
        expect(row.decoding).toBe('VERIFIED');
        expect(row.governor).toBe('script3-soroban-governor');
        expect(row.title ?? '').not.toBe('');
      }

      const votes = await db
        .selectFrom('votes')
        .select(['voter', 'support', 'amount', 'decoding'])
        .where('contract_id', '=', SEED_V3_GOVERNOR)
        .execute();
      expect(votes).toHaveLength(11);
      for (const vote of votes) expect(vote.decoding).toBe('VERIFIED');

      for (const vote of votes) expect(vote.amount).toMatch(/^-?\d+$/);

      const result = await graphql({
        schema,
        source: PROPOSALS,
        contextValue: context(db),
        variableValues: { governor: SEED_V3_GOVERNOR },
      });
      expect(result.errors).toBeUndefined();
      const edges = (result.data?.['proposals'] as { edges: { node: Record<string, unknown> }[] }).edges;
      expect(edges).toHaveLength(6);

      let proposalsWithVotes = 0;
      for (const edge of edges) {
        const detail = await graphql({
          schema,
          source: PROPOSAL_DETAIL,
          contextValue: context(db),
          variableValues: {
            id: String(edge.node['proposalId']),
            governor: SEED_V3_GOVERNOR,
          },
        });
        expect(detail.errors).toBeUndefined();
        const proposal = detail.data?.['proposal'] as {
          tally: Record<string, string> | null;
          votes: { support: string; amount: string }[];
        };
        if (proposal.votes.length === 0) continue;
        proposalsWithVotes += 1;
        const tally = proposal.tally!;
        expect(tally['source']).toBe('EVENT_SUM');
        expect(tally['verified']).toBe(true);
        // Tally equals the sum of this proposal's own votes.
        const sum = { FOR: 0n, AGAINST: 0n, ABSTAIN: 0n } as Record<string, bigint>;
        for (const v of proposal.votes) sum[v.support] = (sum[v.support] ?? 0n) + BigInt(v.amount);
        expect(tally['for']).toBe(sum['FOR']?.toString() ?? '0');
        expect(tally['against']).toBe(sum['AGAINST']?.toString() ?? '0');
        expect(tally['abstain']).toBe(sum['ABSTAIN']?.toString() ?? '0');
      }
      expect(proposalsWithVotes).toBeGreaterThan(0);
    });
  });

  it('leaves the corpus unverified when the governor is not bound', async () => {
    await withMigratedDb(async (db) => {
      await expect(
        replayFixtureDir(db, CORPUS_DIR, loadRegistry()),
      ).rejects.toThrow(/unregistered contract/);

      // With the unregistered contract skipped, nothing is stored and the
      // outcome says so — no silent empty success.
      const outcomes = await replayFixtureDir(db, CORPUS_DIR, loadRegistry(), {
        allowUnregistered: true,
      });
      expect(outcomes.reduce((n, o) => n + o.inserted, 0)).toBe(0);
      expect(outcomes[0]?.skippedUnregistered).toEqual([SEED_V3_GOVERNOR]);
      const rows = await db.selectFrom('proposals').selectAll().execute();
      expect(rows).toEqual([]);
    });
  });
});

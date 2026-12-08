# Delegate metrics and tally formulas

Every number the API exposes is a raw count with a published numerator and
denominator. There is no composite score, no ranking, and no inferred voting
power. If an input is missing, the field says so explicitly instead of showing
a zero.

## `ProposalTally`

| field | definition |
|---|---|
| `against` | sum of `amount` over the proposal's votes with `support = AGAINST` |
| `for` | sum of `amount` over the proposal's votes with `support = FOR` |
| `abstain` | sum of `amount` over the proposal's votes with `support = ABSTAIN` |
| `source` | `EVENT_SUM` — the counts are summed from verified `vote_cast` events |
| `verified` | `true` only when every vote row contributing to the sums decoded as `VERIFIED` |

Votes whose support code is outside the governor's own encoding (0 against,
1 for, 2 abstain) are stored as `UNVERIFIED`, excluded from the three sums, and
force `verified: false`. They are never folded into `AGAINST`.

A tally is `null` when the proposal has no indexed votes at all. The API does
not return `0/0/0` for "no data".

There is no chain read in the indexer today, so no tally claims to be a captured
`get_proposal_votes` value. When such a read is added, it will be labelled
`CHAIN_READ` and compared with the event sum before either is shown as verified.

## `DelegateMetrics`

| field | definition |
|---|---|
| `delegate` | the voter address |
| `votesCast` | number of `vote_cast` rows for this address |
| `proposalsEligible` | proposals in the governor(s) this delegate voted in whose `created_ledger` is at or before the delegate's **last observed vote ledger** |
| `participationRatio` | `votesCast / proposalsEligible`; `null` when the denominator is 0 |
| `delegatedPower` | the literal `unverified` |

### Why the denominator is the observed window

Eligibility strictly means "held voting power at the proposal's snapshot". That
requires reading the votes contract's checkpoints, which the indexer does not
do yet. The published denominator is therefore the number of proposals that had
already been created when the delegate last voted — the window in which their
participation is observable from events alone.

It is a stated proxy, not a claim about snapshot power. When the votes-contract
projection lands, this denominator will be replaced by the snapshot-eligible
count and this page will say which one is in use.

### Why `delegatedPower` is a word, not a number

`delegatedPower` comes from the votes contract's `votes_changed` events or a
checkpoint read. Neither is decoded into the indexer today. Returning `0` would
assert that the delegate has no power; returning a guessed value would be worse.
The API returns `unverified` so a client cannot mistake absence for zero.

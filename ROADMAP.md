# Roadmap

Every item below is an open issue in this repository, linked by number. No
dates are promised, and no item is listed without an issue that states its
acceptance criteria.

## Next

- **#24** Project delegate metrics as raw numerator/denominator pairs with the
  published formulas; never a composite score.
- **#25** Keyset cursor pagination for the `proposals` resolver.
- **#26** Persist risk flags with the matched rule and the risk context used.

## Then

- **#11** Publish the container image with a verified digest (requires a
  configured registry credential; the job fails closed without one).
- **#7** Prometheus metrics for ingestion lag, decode failures and the SPEC
  metrics.

## Later

- **#8** Vote-change subscriptions over Postgres `LISTEN/NOTIFY`.
- **#10** CSV export that mirrors the GraphQL values and keeps the source tag.
- **#9** Galexie/Hubble backfill prototype for history older than RPC retention.

## Not planned

- Any composite delegate score, ranking, or write API. The indexer is read-only
  and its metrics are raw counts.

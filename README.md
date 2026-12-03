# DEMOS Validator Uptime

Audits validator uptime on a Demos network from block 0. It reads blocks from a node's RPC, keeps
per-validator daily counters in SQLite, and serves a monthly report as JSON and as a web page.

## Run

Runs on Bun 1.4.4 or newer.

```sh
bun install
bun run start
```

Open `http://localhost:3070`. The dashboard and the API are open to anyone who can reach the port.
The first sync indexes the whole chain and takes
a while; later syncs only fetch new blocks.

| Variable | Default | Meaning |
|---|---|---|
| `RPC_URL` | `https://demosnode.discus.sh` | Node to read blocks and `/info` from |
| `SYNC_INTERVAL_HOURS` | `1` | How often to fetch new blocks; a failed sync is retried after 5 minutes |
| `PORT` | `3070` | HTTP port; `--port` on the command line overrides it |
| `DB_PATH` | `audit.db` | SQLite file; one file audits one chain |

## What is counted

For every block, per validator:

- `eligible`: the validator was known when the block was produced
- `included`: the block's peerlist names it
- `chosen`: it is in the committee drawn for the block from the parent block
- `signed`: it was chosen and the block carries its signature

Inclusion rate is `included / eligible`; signing rate is `signed / chosen`.

A validator is `inactive` on a day when it had no inclusion that day and on the 7 days before it.
The page leaves inactive validators out of the daily average, the bands and the audited count; their
own rates and counters are unchanged.

The committee draw in `src/draw.js` is a copy of the node's (`getShard.ts`, `poolRules.ts`,
`getCommonValidatorSeed.ts`) and assumes the `committeeBinding` rule.

- A block signed by pool members outside the drawn committee is still counted, and
  `/api/overview` gives their count in `offCommittee`. A chain without `committeeBinding` produces them when
  committee members are offline and others step in.
- If fewer than a quorum of a block's signers are in the pool at all, indexing stops at that block
  and the report says so; nothing after it is counted. Fix the cause, delete the `halted` row from
  the `meta` table, and restart.

## API

- `GET /api/overview`: network, last indexed block, indexed months, each validator's inclusion
  rate per month, and `stakedNeverIncluded`.
- `GET /api/report?month=YYYY-MM` or `?from=YYYY-MM-DD&to=YYYY-MM-DD`: totals, rates and daily
  counters per validator for the period.
- `GET /api/rates?month=YYYY-MM` or `?from=YYYY-MM-DD&to=YYYY-MM-DD`: the data for the node's
  `awardPoints` call: the `validatorRewards` bucket and, for each validator included in at least
  one block of the period, its `address`, `url`, `inclusionRate` and `signingRate`, best inclusion rate
  first. Points are not included; the caller sets them.

## Limits

- The validator set comes from block peerlists only, because the audited node does
  not serve the staked set per block. A validator is eligible from the first block whose peerlist
  names it, and stays eligible after it exits.
- After each sync the node's `getValidators` reply, which is today's staked set only, is compared
  with that set. A validator not in it is flagged `staked: false` and tagged "not staked"; its
  counters are kept. Staked validators no peerlist has ever named are listed in
  `stakedNeverIncluded` on `/api/overview` and are not in the report.
- A block whose parent has an empty peerlist (block 1, whose parent is the genesis block) has no
  pool to draw from, so its signers are taken as its committee.
- Signatures are not verified; the auditor trusts the node it reads from.
- Validator URLs are self-reported by nodes through `/info` and are labels only.

## Test

```sh
bun test
```

The draw is checked against twelve real testnet blocks. `test/blocks.fixture.json` holds fifteen;
the first three only serve as parents.

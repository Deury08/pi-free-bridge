# warp dns key: forward an explicit resolver and surface a dead proxy's reason

Feature: let the bridge hand `warp-minimal` an explicit DNS server, and make a warp
start failure name its cause instead of reading as a dead proxy.

## Specs

S1. The bridge config gains an optional `warpDns` string. When it holds a non-empty
value, the warp child is spawned with `-dns <value>`. When it is absent, empty or
whitespace, the spawn arguments are **byte-identical to today** — no flag, no empty
value, no precedence of our own.

S2. A warp start failure surfaces the child's own stderr tail. `warp-minimal` treats
an invalid resolver as a startup failure: exit 1 with the last stderr line naming the
value verbatim (`config: dns: dns server "nope": not an ip:port`, `port must be
1-65535`, `unspecified address 0.0.0.0`). Collapsing that into a generic "could not
start warp-minimal" gives the operator a dead proxy and no reason, which is the
false-pass shape this project keeps removing.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T11 | Forward `warpDns` as `-dns` when set, capture the child's stderr tail, and report it on failure | S1 S2 | writer | — |

## Log

L1 (source, peer agent, verbatim): "in the relay, surface the child's stderr tail on a
warp start failure. If you collapse it into a generic 'warp did not come up', the
operator sees a dead proxy and no reason".

L2 (source, peer agent, verbatim): "`-dns` and the config key are the same value with
the flag winning only when set, so forwarding only-when-set is right; there is no
precedence you can accidentally break."

L3 (evidence, measured): `core/relay.mjs:1495-1498` builds the spawn args today as
`["-config", installConfig]` only when the install config exists; `:1499` spawns with
`stdio: "ignore"`, so a child's stderr is discarded before anyone can read it. That is
why S2 needs the pipe, not just a better message.

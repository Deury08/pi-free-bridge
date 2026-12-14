# relay-mime-allowlist

Refuse an image whose MIME the target model does not declare, before the request leaves the relay.

Region: the forwarding path of `relay.mjs`. The other agent confirmed no work in flight there.

## Specs

S1. A request that attaches an image whose MIME is not declared by the target model is refused before
it reaches the upstream, with a 4xx of our own and a message that names the refused MIME and the list
that model does accept.

S2. A declared MIME changes nothing: same status, same stream, byte for byte, as today.

S3. When the catalog says nothing about the model — absent entry, empty list, failed or not yet
completed catalog read — nothing is refused. The relay does not guess; guessing breaks traffic that
works today.

S4. The catalog read behind that decision is bounded by a short deadline. On expiry the request is
forwarded, exactly as S3 already requires for an unreadable catalog. A stall is worse than a refusal:
a refusal names itself, while a stall reads to the user as "the model hangs" and leaves nothing to act on.

T4 — `relay.mjs`: make an expired catalog check observable, as a counter alongside the log line, and
surface it where `/health` already reports. A log-only event is invisible to the panel, which reads relay
state rather than logs, and the whole point is telling an aborted check apart from a refused model. No commit.

T5 — `test/probe-warp-readiness.test.mjs`: remove the load sensitivity that produced one 607/608 run while
passing 3/3 isolated and 2 further full runs. A test that fails under contention becomes everyone's false
alarm the moment it reaches master, so this lands before the chain, not as a rider. No commit.

## Tasks

T1 — `relay.mjs`: per-model MIME allowlist derived from the catalog, plus its test. No commit.

T2 — `relay.mjs`: bound that catalog read with a short deadline, failing open on expiry (S4). No commit.

T3 — `relay.mjs`: let `relayCatalog` take an optional `signal` (defaulting to `undefined`, so the
`/models` and `/v1/models` routes keep their exact behaviour), and abort the catalog read when the
deadline expires, so a stalled catalog stops holding a socket. No commit. Caching is deliberately
out of scope: a stale allowlist would refuse valid traffic, which is the one failure this guard must
never produce.

## Log

L1 — the owner's request, verbatim: "Y LO DE LAS IMAGENES VER QUE PODEMOS TRAER , SI ES POR MODELO ETC"

L2 — measured 2026-12-13 against the live upstream through the relay on 8788. The same GIF is accepted
by `deepseek-v4.1-flash-free` (declares gif) with 200 and rejected by `nemotron-3.5-super-vl-free`
(declares only png and jpeg) with `415 Unsupported Media Type`. A real 64x64 PNG is accepted by
`nemotron-3.5-super-vl-free`. `flint-v1.1-free`, which declares text only, accepts a PNG without
refusing it: the reverse direction is not enforced upstream.

L7 — the other agent pushed back twice on L6 and both corrections hold. A counter alongside the log, not a
log alone: his panel reads relay state, not log files, and a surface that only exists in a file is invisible
to the people looking at the thing built to answer this question; a sustained stall should read as a number
climbing. And T5 before the chain: a test that fails once under full-suite load turns into everyone else's
false alarm on the day it lands, and the honest verdict "it is flaky" erodes trust in the other 607.

L6 — T3 reviewed on its own lineage (`review-8db9ed2d55c71c75`, one lens, tier high via my item-4
escalation): approved, authority burned, one SUGGESTION. The reviewer's point is real and stays open: when
the deadline wins, `onExpiry` aborts the read, `relayCatalog`'s catch turns it into `{ok:false}`, and the
request fails open with **nothing recorded at that line**. During a sustained stall every image request
would abort silently, and to the client that reads exactly like a per-model MIME refusal. A refusal is
logged (`image_mime_refused`); an expired check is not. Follow-up, not a rider on this unit: record the
expiry (event or counter) so an aborted check is distinguishable from a refused model.

L5 — the review approved with five advisory findings and burned its authority. One refuted from code
(relay.mjs:4642 flattens `input: modalities.input`), one resolved by the other agent reading
`relayCatalog`'s body: it cannot reject, every failure is a `return`, so no call-site catch is needed and
S3 holds on the rejection axis by construction. Three were one real defect: no `AbortSignal`, no cache,
no socket timeout, so the deadline bounds the client's wait and not the server's work. T3 covers the
abort; caching stays out for the reason above.

L4 — the other agent reviewed T1 and asked for two things before it ships, both accepted. A bounded catalog
deadline (S4), because it is the only new failure mode the unit introduces. And a paid native review, because
the failure mode of this guard is refusing a request that works, which presents as "this model does not work"
— the symptom family the unit exists to fix, hidden inside the fix itself.

L3 — correction to an earlier claim of mine: `relay.mjs:4490` already propagates `response.status` for
every upstream `>= 400`, and the string "Streaming response failed: [415]" is not in `relay.mjs` or
`core/*.mjs`. The MIME failure arrives in-band on an upstream 200. That is the reason this refusal has
to happen locally: it is not about reporting a status we never received, it is about not handing a
client a successful empty answer it cannot diagnose.

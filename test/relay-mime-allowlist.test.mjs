// Tests for the per-model image MIME allowlist (relay-mime-allowlist T1, S1-S3).
//
// Run: node --test test/relay-mime-allowlist.test.mjs
//
// No port is bound and no network is touched: `forward()` is exported for
// exactly this, and the upstream is a stubbed `fetch`. That is what turns "a
// refused request makes NO upstream call" into an observation of a call log
// instead of an inference about a socket nobody opened.
//
// The catalog here is the vendor's own payload shape — prices nested under
// `cost.text.<kind>.price`, MIME types under `modalities.input` — because the
// allowlist must be derived from what `/models` already serves, not from a
// second hand-written table (S1) and not from a guess (S3).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";

import { forward, handle, relayCatalog, warpStateForTests } from "../relay.mjs";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const UPSTREAM = "https://gate.example.test";
const CHAT_PATH = "/v1/chat/completions";
const CHAT_URL = `${UPSTREAM}${CHAT_PATH}`;
const CATALOG_URL = `${UPSTREAM}/models`;

// `warpMode: "off"` keeps this to one egress and at most two outbound calls per
// request: the catalog read and the chat POST. The proxy is never dialled in
// this mode, so no port is bound and none is contacted.
const CONFIG = {
	upstream: UPSTREAM,
	userAgent: "pi-free-bridge-test",
	apiKey: "public",
	session: "ses_test",
	cwd: ".",
	sessionSource: "test",
	warpMode: "off",
	warpProxy: "http://127.0.0.1:9",
	warpHealthPath: "/health",
};

// The two formats measured against the live upstream (L2): the GIF is the one
// `nemotron-3.5-super-vl-free` refused in-band, the PNG is the one it took.
const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p1D2AAAAAElFTkSuQmCC";

const SSE = Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');

const catalogEntry = (id, input) => ({
	id,
	name: id,
	family: id.replace(/-free$/, ""),
	modalities: { input },
	limit: { context: 200000, output: 32000 },
	cost: { text: { input: { price: 0 }, output: { price: 0 } } },
	capabilities: { reasoning: { supported: false } },
});

/** The vendor catalog: one vision model with png+jpeg, one with gif, one that
 *  declares text only, and one that declares the bare `image` token. */
function upstreamCatalog() {
	return {
		data: [
			catalogEntry("nemotron-3.5-super-vl-free", ["text", "image/png", "image/jpeg"]),
			catalogEntry("deepseek-v4.1-flash-free", ["text", "image/gif", "image/png", "image/jpeg"]),
			catalogEntry("flint-v1.1-free", ["text"]),
			catalogEntry("bare-token-free", ["text", "image"]),
		],
	};
}

const sseResponse = () =>
	new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } });

/** Stub `fetch` and record every outbound call. Restored by the caller. */
function installUpstream({ catalog = () => sseJson(upstreamCatalog()), chat = () => sseResponse() } = {}) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const call = {
			url: String(url),
			method: String(opts.method ?? "GET").toUpperCase(),
			body: opts.body,
			// Recorded so "the read was cancelled" is an observation, not an
			// inference about a socket nobody kept a handle on.
			signal: opts.signal,
		};
		calls.push(call);
		if (call.url === CATALOG_URL) return catalog(call);
		if (call.url === CHAT_URL) return chat(call);
		throw new Error(`unexpected outbound call: ${call.method} ${call.url}`);
	};
	return {
		calls,
		catalogCalls: () => calls.filter((call) => call.url === CATALOG_URL),
		chatCalls: () => calls.filter((call) => call.method === "POST" && call.url === CHAT_URL),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const sseJson = (payload) =>
	new Response(JSON.stringify(payload), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

function fakeRelayRes() {
	const res = new EventEmitter();
	res.headersSent = false;
	res.writableEnded = false;
	res.status = 0;
	const chunks = [];
	res.writeHead = (status, headers) => {
		res.status = status;
		res.headers = { ...(headers ?? {}) };
		res.headersSent = true;
		return res;
	};
	res.write = (chunk) => (chunks.push(Buffer.from(chunk)), true);
	res.end = (chunk) => {
		if (chunk) chunks.push(Buffer.from(chunk));
		res.writableEnded = true;
		res.emit("close");
		return res;
	};
	res.raw = () => Buffer.concat(chunks);
	res.body = () => Buffer.concat(chunks).toString("utf8");
	res.json = () => JSON.parse(res.body());
	return res;
}

const fakeReq = (payload) => Readable.from([Buffer.from(JSON.stringify(payload))]);

/** One chat request with the given image parts, driven through the real
 *  `forward()` path. */
async function send({ model, parts, messages }) {
	const res = fakeRelayRes();
	const content = parts ?? [];
	await forward(
		fakeReq({
			model,
			messages: messages ?? [
				{ role: "system", content: "You are Pi." },
				{ role: "user", content },
			],
		}),
		res,
		CHAT_PATH,
		CONFIG,
	);
	return res;
}

const imagePart = (url) => ({ type: "image_url", image_url: { url } });
const textPart = (text) => ({ type: "text", text });

// ---------------------------------------------------------------------------
// S1 — an undeclared image MIME is refused before it reaches the upstream
// ---------------------------------------------------------------------------

test("forward: an undeclared image MIME is refused with 415 and names it (S1)", async () => {
	// `nemotron-3.5-super-vl-free` declares png and jpeg. The live upstream
	// answered 415 for a GIF *inside a 200 the client already saw as successful*
	// (L2/L3), so the refusal has to be ours and has to happen first.
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "nemotron-3.5-super-vl-free",
			parts: [textPart("what is this?"), imagePart(GIF)],
		});

		assert.equal(res.status, 415, "the refusal is a 4xx of our own");
		assert.deepEqual(res.json(), {
			error: {
				message:
					"model nemotron-3.5-super-vl-free does not accept image type image/gif; it accepts image/png, image/jpeg",
			},
		});
		assert.equal(upstream.chatCalls().length, 0, "the refused request must not reach the upstream");
		assert.equal(
			upstream.catalogCalls().length,
			1,
			"the accepted list comes from the catalog `/models` serves, not from a table in the code",
		);
	} finally {
		upstream.restore();
	}
});

test("forward: the refusal names the undeclared MIME when a declared one comes first (S1)", async () => {
	// A png-first request must not be waved through just because its first image
	// is fine: the model still cannot read the gif behind it.
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "nemotron-3.5-super-vl-free",
			parts: [imagePart(PNG), imagePart(GIF)],
		});

		assert.equal(res.status, 415);
		assert.equal(
			res.json().error.message,
			"model nemotron-3.5-super-vl-free does not accept image type image/gif; it accepts image/png, image/jpeg",
			"the message names the MIME that was refused, not the one that was fine",
		);
		assert.equal(upstream.chatCalls().length, 0);
	} finally {
		upstream.restore();
	}
});

test("forward: a declared MIME is forwarded byte for byte (S2)", async () => {
	// The differential: the same request with an allowlist that covers it and
	// with no usable allowlist at all. Anything the check changed on the wire
	// would show up as a difference in the POST body or the delivered stream.
	const declared = installUpstream();
	let declaredRes;
	let declaredPost;
	try {
		declaredRes = await send({
			model: "deepseek-v4.1-flash-free",
			parts: [textPart("what is this?"), imagePart(GIF)],
		});
		declaredPost = declared.chatCalls()[0]?.body;
	} finally {
		declared.restore();
	}

	const noAllowlist = installUpstream({ catalog: () => new Response("", { status: 500 }) });
	let baselineRes;
	let baselinePost;
	try {
		baselineRes = await send({
			model: "deepseek-v4.1-flash-free",
			parts: [textPart("what is this?"), imagePart(GIF)],
		});
		baselinePost = noAllowlist.chatCalls()[0]?.body;
	} finally {
		noAllowlist.restore();
	}

	assert.equal(declaredRes.status, 200, "a declared MIME keeps today's status");
	assert.deepEqual(declaredRes.raw(), SSE, "the stream is unchanged");
	assert.deepEqual(declaredRes.raw(), baselineRes.raw(), "the delivered bytes are identical to today's");
	assert.equal(typeof declaredPost, "string");
	assert.equal(declaredPost, baselinePost, "the outbound body is byte-identical to today's");
	const forwarded = JSON.parse(declaredPost);
	assert.equal(forwarded.messages[1].content[1].image_url.url, GIF, "the data URL travels untouched");
	assert.equal(forwarded.stream, true, "the outbound stream pin is untouched");
});

test("forward: text-only traffic reads no catalog at all (S2)", async () => {
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "nemotron-3.5-super-vl-free",
			parts: [textPart("no image here")],
		});

		assert.equal(res.status, 200);
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.catalogCalls().length, 0, "a request with no image costs no extra call");
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

// ---------------------------------------------------------------------------
// S3 — when the catalog says nothing about the model, nothing is refused
// ---------------------------------------------------------------------------

test("forward: an unknown model lets an image through (S3)", async () => {
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "not-in-catalog-free",
			parts: [imagePart(GIF)],
		});

		assert.equal(res.status, 200, "an absent catalog entry is not evidence against the model");
		assert.deepEqual(res.raw(), SSE);
		const posts = upstream.chatCalls();
		assert.equal(posts.length, 1);
		assert.equal(JSON.parse(posts[0].body).messages[1].content[0].image_url.url, GIF);
	} finally {
		upstream.restore();
	}
});

test("forward: an unavailable catalog lets an image through (S3)", async () => {
	const upstream = installUpstream({ catalog: () => new Response("", { status: 502 }) });
	try {
		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200);
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

test("forward: a catalog read that throws lets an image through (S3)", async () => {
	const upstream = installUpstream({
		catalog: () => {
			throw new Error("catalog unreachable");
		},
	});
	try {
		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200);
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

test("forward: a model that declares no image MIME lets it through (S3)", async () => {
	// `flint-v1.1-free` declares text only and accepted a PNG it never declared
	// (L2). An empty image list is the catalog saying nothing (S3), and refusing
	// there would break traffic that works today.
	const upstream = installUpstream();
	try {
		const res = await send({ model: "flint-v1.1-free", parts: [imagePart(PNG)] });

		assert.equal(res.status, 200);
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

test("forward: a bare `image` capability token is not a MIME list (S3)", async () => {
	const upstream = installUpstream();
	try {
		const res = await send({ model: "bare-token-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200, "a token names no MIME type, so it cannot authorise or forbid one");
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

test("forward: a plain HTTP image URL is unknown, so it is left alone (S3)", async () => {
	// The relay never fetches that URL, so it cannot know what MIME arrives.
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "nemotron-3.5-super-vl-free",
			parts: [imagePart("https://example.test/cat.gif")],
		});

		assert.equal(res.status, 200);
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1);
		assert.equal(upstream.catalogCalls().length, 0, "an unknown MIME is not even worth a catalog read");
	} finally {
		upstream.restore();
	}
});

test("forward: a data URL with no media type is unknown, so it is left alone (S3)", async () => {
	const upstream = installUpstream();
	try {
		const res = await send({
			model: "nemotron-3.5-super-vl-free",
			parts: [imagePart("data:;base64,R0lGODlhAQABAAAAACw=")],
		});

		assert.equal(res.status, 200);
		assert.equal(upstream.chatCalls().length, 1);
	} finally {
		upstream.restore();
	}
});

// ---------------------------------------------------------------------------
// S4 — the catalog read is bounded, and its expiry forwards the request
// ---------------------------------------------------------------------------

/** How far past the deadline a settle has to be for "late" to be unambiguous:
 *  beyond the 2 s ceiling S4 allows, leaving no room for it to have won. */
const LATE_SETTLE_MS = 2500;

/** A live timer is the one active resource that could hold this process open
 *  after the request it belonged to finished. */
const activeTimers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

test("forward: a stalled catalog read cannot hold the request (S4)", { timeout: 15000 }, async () => {
	// An unbounded read here is the only new failure mode the guard introduces,
	// and it is the worse one: the request never leaves, which reads to the user
	// as "the model hangs" and leaves nothing to act on (S4). The deadline
	// forwards instead, exactly as S3 already does for an unreadable catalog.
	const upstream = installUpstream({ catalog: () => new Promise(() => {}) });
	try {
		const timersBefore = activeTimers();
		const startedAt = Date.now();
		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });
		const elapsed = Date.now() - startedAt;

		assert.equal(res.status, 200, "on expiry the request is forwarded, never refused");
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1, "the chat POST leaves while the catalog is still stalled");
		assert.ok(elapsed < 5000, `bounded by the deadline, not by the stalled catalog (${elapsed} ms)`);
		assert.equal(activeTimers(), timersBefore, "the deadline timer is cleared, so it cannot hold the process open");
	} finally {
		upstream.restore();
	}
});

test("forward: a catalog that settles after the deadline changes nothing (S4)", { timeout: 20000 }, async () => {
	// Losing the race must not leak. The catalog below WOULD refuse this gif if
	// it had been consulted, so a 200 proves the abandoned read never applied —
	// and it must neither raise nor send anything once it finally answers.
	let chatCallsWhenCatalogSettled;
	let onCatalogSettled;
	const catalogSettled = new Promise((resolve) => {
		onCatalogSettled = resolve;
	});
	const upstream = installUpstream({
		catalog: () =>
			new Promise((resolve) => {
				setTimeout(() => {
					chatCallsWhenCatalogSettled = upstream.chatCalls().length;
					resolve(sseJson(upstreamCatalog()));
					onCatalogSettled();
				}, LATE_SETTLE_MS);
			}),
	});
	const escaped = [];
	const onUnhandled = (reason) => escaped.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200, "the gif is forwarded on the deadline, as S3 already requires");
		assert.deepEqual(res.raw(), SSE);
		await catalogSettled;
		assert.equal(chatCallsWhenCatalogSettled, 1, "the chat POST left before the catalog ever answered");
		assert.equal(upstream.chatCalls().length, 1, "the late catalog causes no second attempt");
		assert.deepEqual(escaped, [], "the abandoned read escapes nothing");
	} finally {
		process.off("unhandledRejection", onUnhandled);
		upstream.restore();
	}
});

// ---------------------------------------------------------------------------
// T3 — the deadline aborts the read instead of leaving it behind
// ---------------------------------------------------------------------------

/** A catalog read that never answers on its own, and records the signal it was
 *  handed plus the abort it observed. A stub that REJECTS on abort is closer to
 *  a real `fetch`, which rejects the abandoned request with an AbortError —
 *  resolving here would leave the AbortError path never exercised. */
function stalledCatalog() {
	const reads = [];
	const read = (call) => {
		const entry = { signal: call.signal, aborts: 0, abortedAt: undefined };
		reads.push(entry);
		return new Promise((_resolve, reject) => {
			call.signal?.addEventListener("abort", () => {
				entry.aborts += 1;
				entry.abortedAt = Date.now();
				const err = new Error("The operation was aborted.");
				err.name = "AbortError";
				reject(err);
			});
		});
	};
	return { reads, read };
}

/** One macrotask, so a rejection raised during the request would have been
 *  reported before the assertions below read the list. */
const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("forward: the deadline aborts the catalog read (T3)", { timeout: 15000 }, async () => {
	// The deadline bounds the client's wait (S4). On its own it does not end the
	// read: the socket and the work would outlive the request that gave up on
	// them. The abort is what ends them.
	const catalog = stalledCatalog();
	const upstream = installUpstream({ catalog: catalog.read });
	const escaped = [];
	const onUnhandled = (reason) => escaped.push(reason);
	process.on("unhandledRejection", onUnhandled);
	let thrown;
	let res;
	try {
		try {
			res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });
		} catch (err) {
			thrown = err;
		}
		await nextTurn();

		assert.equal(catalog.reads.length, 1, "the guard read the catalog once");
		assert.ok(catalog.reads[0].signal, "the read is asked for with a signal it can be cancelled through");
		assert.equal(catalog.reads[0].aborts, 1, "the catalog fetch observes exactly one abort");
		assert.equal(thrown, undefined, "an aborted read is a `return` inside relayCatalog, never a throw (S3)");
		assert.deepEqual(escaped, [], "the aborted read escapes nothing as an unhandled rejection");
		assert.equal(res.status, 200, "the aborted read fails open, exactly as an unreadable catalog does");
		assert.deepEqual(res.raw(), SSE);
		assert.equal(upstream.chatCalls().length, 1, "and the request is still forwarded");
	} finally {
		process.off("unhandledRejection", onUnhandled);
		upstream.restore();
	}
});

test("forward: a catalog that answers in time is never aborted (T3)", { timeout: 15000 }, async () => {
	// The abort exists for the read that outlived the deadline, and for nothing
	// else. This catalog answers in time and WOULD refuse the gif, so a 415 is
	// what a read cut short by a racing abort could not produce.
	const observed = { abortedWhileInFlight: undefined, signal: undefined };
	const upstream = installUpstream({
		catalog: (call) => {
			observed.signal = call.signal;
			return new Promise((resolve) => {
				setTimeout(() => {
					observed.abortedWhileInFlight = call.signal ? call.signal.aborted : null;
					resolve(sseJson(upstreamCatalog()));
				}, 5);
			});
		},
	});
	try {
		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.ok(observed.signal, "a cancellable read is what the guard asks for");
		assert.equal(observed.abortedWhileInFlight, false, "the read reached its own answer, never cut short");
		assert.equal(res.status, 415, "and its answer applied: the undeclared gif is still refused (S1)");
		assert.equal(upstream.chatCalls().length, 0);
	} finally {
		upstream.restore();
	}
});

test("forward: overlapping requests never share a catalog abort controller (T3)", { timeout: 20000 }, async () => {
	// A shared controller is a defect that only surfaces under load: the first
	// request's deadline would cancel the second request's read, which would
	// then fail open on a catalog it never got to see. Per request, always.
	const catalog = stalledCatalog();
	const upstream = installUpstream({ catalog: catalog.read });
	try {
		const [first, second] = await Promise.all([
			send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] }),
			send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(PNG)] }),
		]);

		assert.equal(catalog.reads.length, 2, "each request read the catalog for itself");
		assert.notEqual(catalog.reads[0].signal, catalog.reads[1].signal, "each request brings its own controller");
		assert.deepEqual(
			catalog.reads.map((read) => read.aborts),
			[1, 1],
			"each expiry aborts its own read, and only its own",
		);
		assert.equal(first.status, 200, "both requests fail open on their own stalled read");
		assert.equal(second.status, 200);
		assert.equal(upstream.chatCalls().length, 2, "and both are forwarded");
	} finally {
		upstream.restore();
	}
});

test("relayCatalog: the /models routes still pass no signal (T3)", async () => {
	// `/models` and `/v1/models` answer through this same function and ask for no
	// cancellation, so their outbound init stays exactly today's: same call, no
	// signal, same catalog.
	const upstream = installUpstream();
	try {
		const catalog = await relayCatalog(CONFIG);

		assert.equal(catalog.ok, true);
		assert.deepEqual(
			catalog.models.map((model) => model.id),
			["bare-token-free", "deepseek-v4.1-flash-free", "flint-v1.1-free", "nemotron-3.5-super-vl-free"],
		);
		const calls = upstream.catalogCalls();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "GET");
		assert.equal(calls[0].signal, undefined, "no signal, so nothing can abort the route's read");
	} finally {
		upstream.restore();
	}
});

// ---------------------------------------------------------------------------
// T4 — an expired catalog check is counted, not only logged
// ---------------------------------------------------------------------------

/** The counter as relay state reports it. Read on both sides of a request and
 *  asserted as a delta: the counter is process-wide, so an absolute value would
 *  be a claim about every test that ran before this one. */
const expiredChecks = () => warpStateForTests().imageMimeChecksExpired;

test("forward: an expired catalog check increments the counter by exactly one (S4, T4)", { timeout: 15000 }, async () => {
	// An expired check and a refusal leave the client with the same thing — an
	// answer that is not what it asked for — and only the refusal was ever
	// recorded (L6). The counter is what separates them for a reader of relay
	// state, so an expiry has to move it, and move it once per expiry (T4).
	const upstream = installUpstream({ catalog: () => new Promise(() => {}) });
	try {
		const before = expiredChecks();
		assert.ok(Number.isFinite(before), `the counter reads as a number, not ${typeof before}`);

		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200, "the expiry still forwards, exactly as S3/S4 require");
		assert.deepEqual(res.raw(), SSE);
		assert.equal(
			expiredChecks(),
			before + 1,
			"one request that outlived the deadline is one expired check, counted in relay state",
		);

		// Advisory: the counter is a claim about /health, so prove it through a
		// real /health request, not only through the test helper.
		const health = fakeRelayRes();
		await handle({ method: "GET", url: "/health", headers: {}, on() {} }, health, CONFIG);
		assert.equal(health.status, 200, "the diagnostic endpoint answers 200");
		assert.equal(
			health.json().imageMimeChecksExpired,
			before + 1,
			"the expiry counter is published on a real /health response, not only to a test helper",
		);
	} finally {
		upstream.restore();
	}
});

test("forward: a catalog that answers in time increments no expiry counter (S4, T4)", { timeout: 15000 }, async () => {
	// The counter dates the deadline, not the image path: a count that moved on
	// every image request would read as a permanent stall and prove nothing.
	const upstream = installUpstream();
	try {
		const before = expiredChecks();

		const res = await send({ model: "deepseek-v4.1-flash-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 200, "a declared MIME is forwarded as today (S2)");
		assert.equal(upstream.catalogCalls().length, 1, "the catalog was read, so this was a real check");
		assert.equal(expiredChecks(), before, "a check that reached its answer never expired");
	} finally {
		upstream.restore();
	}
});

test("forward: a refused MIME increments no expiry counter (S1, T4)", { timeout: 15000 }, async () => {
	// This is the whole reason the counter exists: an aborted check must not be
	// confusable with a refused model (L6). A 415 is recorded as a refusal
	// (`image_mime_refused`), and the expiry counter has to stay put or the two
	// would be the same number.
	const upstream = installUpstream();
	try {
		const before = expiredChecks();

		const res = await send({ model: "nemotron-3.5-super-vl-free", parts: [imagePart(GIF)] });

		assert.equal(res.status, 415, "the undeclared gif is still refused (S1)");
		assert.equal(upstream.chatCalls().length, 0);
		assert.equal(expiredChecks(), before, "a refusal is not an expiry");
	} finally {
		upstream.restore();
	}
});
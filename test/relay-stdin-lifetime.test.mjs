// Issue #39 — `bun relay.mjs` prints its listening line, exits 0, and leaves no
// socket behind. In a container that happens every time.
//
// The relay takes its lifetime from stdin: the editor holds the pipe open, and
// its end means the owner is gone. A container starts the relay with stdin on
// /dev/null, which reads EOF immediately — an EOF that was never a lease
// ending. Nothing recorded which of the two it was, so both ended the relay.
//
// The obvious discriminator does not work: `readableEnded` and `destroyed` are
// false at startup for /dev/null, for a closed fd 0 AND for a live pipe. They
// only become true AFTER the EOF they are supposed to predict. Measured:
//
//   stdin         isFIFO  isSocket  isCharacterDevice  isFile
//   /dev/null     false   false     true               false
//   closed fd 0   false   false     true               false   (node substitutes /dev/null)
//   live pipe     true    false     false              false   (a literal pipe)
//   stdio:"pipe"  false   TRUE      false              false   (what the editor spawns)
//   regular file  false   false     false              true
//
// So the fd itself is the only evidence, and a socket has to count: a pipe that
// Node creates with stdio:"pipe" reports isSocket, not isFIFO. Missing it would
// leave an orphan relay holding the port every time the editor closed.
//
// Run: node --test test/relay-stdin-lifetime.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { statSync } from "node:fs";
import test from "node:test";

import { armStdinLifetime, stdinIsLiveLease } from "../relay.mjs";

/** A fake fstat for the shapes we cannot create portably in a test. */
const stats = ({ isFIFO = false, isSocket = false } = {}) => () => ({
	isFIFO: () => isFIFO,
	isSocket: () => isSocket,
});

/* ------------------------------------------------------------------ */
/* 1. Which stdin is a lease and which is a hole.                       */
/* ------------------------------------------------------------------ */

test("a terminal is a live lease", () => {
	assert.equal(stdinIsLiveLease({ isTTY: true, fstat: stats() }), true);
});

test("a real pipe is a live lease", () => {
	assert.equal(stdinIsLiveLease({ isTTY: false, fstat: stats({ isFIFO: true }) }), true);
});

test("the socket Node makes for stdio pipe is a live lease", () => {
	// This is the editor's own spawn: `stdio: ["pipe", ...]` yields a socket, not
	// a FIFO. Treating it as a hole would orphan the relay on every editor exit.
	assert.equal(stdinIsLiveLease({ isTTY: false, fstat: stats({ isSocket: true }) }), true);
});

test(
	"a character device such as /dev/null is a hole, not a lease",
	{ skip: process.platform === "win32" ? "/dev/null does not exist on Windows; the stub below covers the same shape" : false },
	() => {
		// The real /dev/null, not a stub: this is the container's stdin.
		const devNull = statSync("/dev/null");
		assert.equal(stdinIsLiveLease({ isTTY: false, fstat: () => devNull }), false);
	},
);

test("a character device is a hole, not a lease (portable stub)", () => {
	const charDevice = {
		isFIFO: () => false,
		isSocket: () => false,
		isCharacterDevice: () => true,
		isFile: () => false,
	};
	assert.equal(stdinIsLiveLease({ isTTY: false, fstat: () => charDevice }), false);
});

test("an unreadable fd 0 is a hole, not a lease", () => {
	const closed = () => {
		const err = new Error("EBADF: bad file descriptor, fstat");
		err.code = "EBADF";
		throw err;
	};
	assert.equal(stdinIsLiveLease({ isTTY: false, fstat: closed }), false);
});

test("a regular file is a hole: there is no parent holding it open", () => {
	const file = statSync(new URL("../package.json", import.meta.url));
	assert.equal(stdinIsLiveLease({ isTTY: false, fstat: () => file }), false);
});

/* ------------------------------------------------------------------ */
/* 2. The handlers honour that decision.                                */
/* ------------------------------------------------------------------ */

function fakeStdin() {
	const stdin = new EventEmitter();
	stdin.resume = () => stdin;
	return stdin;
}

test("end, close and error do not end the relay when stdin was never a lease", () => {
	const stdin = fakeStdin();
	const exits = [];
	armStdinLifetime(stdin, false, (code) => exits.push(code));

	for (const event of ["end", "close", "error"]) stdin.emit(event);
	assert.deepEqual(exits, [], "a container must keep serving after stdin reads EOF at boot");
});

test("end still ends the relay when a real lease closes", () => {
	const stdin = fakeStdin();
	const exits = [];
	armStdinLifetime(stdin, true, (code) => exits.push(code));

	stdin.emit("end");
	assert.deepEqual(exits, [0], "a crashed editor must still take its relay with it");
});

test("close and error end it too when the lease is live, but only once", () => {
	const stdin = fakeStdin();
	const exits = [];
	armStdinLifetime(stdin, true, (code) => exits.push(code));

	stdin.emit("close");
	stdin.emit("error");
	assert.deepEqual(exits, [0], "end, close and error are the same ending: the exit is a one-shot latch, not one call per event");
});

// Host-neutral download progress plumbing.
//
// Plain JavaScript on purpose: only Node builtins, nothing from Pi. Two
// downloads in this package need the same readout — the warp-minimal release and
// the relay release — so the helpers live here once and both paths import them
// (multi-host-bridge T1b moved them out of `index.ts` for exactly that reason).
//
// Nothing in this file fetches anything: the caller owns the request and hands
// the response body in, so a host without Pi's UI can report progress its own way.

// ---------------------------------------------------------------------------
// Download progress
// ---------------------------------------------------------------------------
//
// Every file this extension downloads says how far along it is. The honest
// constraint is that a percentage is a claim about the whole file: it is shown
// only when the server said how big the body is (`content-length`), never
// guessed — not from the release API's `size`, not from an assumption that a
// finished stream was the whole file. A body read is all-or-nothing: a stream
// that fails midway rejects, so the caller's existing failure path runs and no
// truncated archive or binary can be written, verified or renamed into place.

/** Same base the install prompts already use for an asset size (`(1.9 MB)`),
 *  so the live readout and the consent prompt never disagree. */
const DOWNLOAD_BYTES_PER_MB = 1048576;

/** How long a progress line may go unrepeated when the percentage does not
 *  move. One notification per chunk would flood Pi's UI and slow the very
 *  download it describes. */
const DOWNLOAD_PROGRESS_INTERVAL_MS = 100;

/** A byte count the way the install prompts state one: `1.9 MB`. */
export function formatDownloadSize(bytes) {
	return `${(Math.max(0, bytes) / DOWNLOAD_BYTES_PER_MB).toFixed(1)} MB`;
}

/** Percentage of a known total received so far, or undefined when there is no
 *  usable total. A missing, zero, negative or non-finite total has no
 *  percentage: dividing by it would invent a 0% or 100% the server never
 *  promised. Clamped at 100 for a server that overruns its own header. */
export function downloadPercent(received, total) {
	if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return undefined;
	if (!Number.isFinite(received) || received <= 0) return 0;
	return Math.min(100, Math.floor((received / total) * 100));
}

/** The one line the user reads while a download runs:
 *
 *   Downloading warp-minimal v0.5.0… 47% (1.9 MB / 4.0 MB)
 *   Downloading relay.js v0.6.0… 1.9 MB (size unknown)
 *
 *  `label` is the wording the caller already announces; the numbers and the
 *  percentage are appended to it rather than replacing it. */
export function formatDownloadProgress(input) {
	const percent = downloadPercent(input.received, input.total);
	if (percent === undefined) {
		return `${input.label} ${formatDownloadSize(input.received)} (size unknown)`;
	}
	return `${input.label} ${percent}% (${formatDownloadSize(input.received)} / ${formatDownloadSize(input.total)})`;
}

/** `content-length` as a byte count, or undefined when the server did not send
 *  a usable one — a chunked response, a garbage header, a zero total. */
export function contentLengthFrom(headers) {
	const raw = headers?.get("content-length");
	if (raw === null || raw === undefined) return undefined;
	const value = Number(raw.trim());
	if (!Number.isFinite(value) || value <= 0) return undefined;
	return Math.trunc(value);
}

/** @typedef {(received: number, force?: boolean) => void} DownloadProgressReporter */

/** Throttled progress emitter: at most one line per interval, plus one for
 *  every whole percentage point that moves, plus one when the caller forces it
 *  (the final line, so the readout ends on the real byte count). `now` and
 *  `intervalMs` are injectable so the throttle is testable without sleeping.
 *  @returns {DownloadProgressReporter} */
export function createDownloadReporter(input) {
	const now = input.now ?? Date.now;
	const intervalMs = input.intervalMs ?? DOWNLOAD_PROGRESS_INTERVAL_MS;
	let lastAt;
	let lastPercent;
	return (received, force = false) => {
		const at = now();
		const percent = downloadPercent(received, input.total);
		if (!force && lastAt !== undefined) {
			const moved = percent !== undefined && percent !== lastPercent;
			if (!moved && at - lastAt < intervalMs) return;
		}
		lastAt = at;
		lastPercent = percent;
		input.report(formatDownloadProgress({ label: input.label, received, total: input.total }));
	};
}

/** Stream a response body, reporting progress as bytes arrive, and resolve with
 *  the complete body. Never resolves with a partial body: a stream that errors
 *  midway rejects, so a drop in the middle of a download surfaces as a failed
 *  download rather than a short one.
 *  @returns {Promise<Buffer>} */
export async function readDownloadBody(input) {
	if (!input.body) throw new Error(`download of ${input.label} returned no body`);
	const notify = input.report
		? createDownloadReporter({
				label: input.label,
				total: input.total,
				report: input.report,
				now: input.now,
				intervalMs: input.intervalMs,
			})
		: undefined;

	const reader = input.body.getReader();
	const chunks = [];
	let received = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value || value.byteLength === 0) continue;
		chunks.push(Buffer.from(value));
		received += value.byteLength;
		notify?.(received);
	}
	// Only a fully read body reaches this line, so the last thing the user sees
	// before the success message is the complete size.
	notify?.(received, true);
	return Buffer.concat(chunks);
}

#!/usr/bin/env node
// Fetch `warp-minimal` for the image at build time (multi-host-bridge T5).
//
// Two paths, in this order:
//
// 1. The extension's own installer. It asks the release API for this platform's
//    asset and verifies the sha256 against the release's `checksums.txt`, so the
//    image gets the binary the extension would install. This is what runs
//    normally.
// 2. A pinned release URL, given as `WARP_MINIMAL_URL`. The unauthenticated
//    GitHub API allows sixty requests an hour per IP, and a build machine shares
//    that budget with everything else on the network — a build that dies because
//    somebody else spent the quota is a bad build. The fallback still verifies
//    against `checksums.txt`, it just names the version instead of asking which
//    one is latest.
//
// Usage: fetch-warp.mjs <destination-dir>

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { findWarpAsset, installWarpBinary } from "../../../core/warp.mjs";

const destination = process.argv[2];
if (!destination) {
	console.error("fetch-warp: usage: fetch-warp.mjs <destination-dir>");
	process.exit(1);
}

/** The last path segment of a URL, without its query. */
function fileNameOf(url) {
	const path = new URL(url).pathname;
	return path.slice(path.lastIndexOf("/") + 1);
}

/** The pinned-release path: download, verify against the release's checksums,
 *  extract, and hand back the binary. Mirrors what the installer does, minus the
 *  API call that decides which release. */
async function fromPinnedUrl(url) {
	const name = fileNameOf(url);
	const tag = new URL(url).pathname.split("/").slice(-2)[0] ?? "pinned";
	const base = url.slice(0, url.lastIndexOf("/"));
	const work = mkdtempSync(join(tmpdir(), "pfb-warp-build-"));

	const archive = join(work, name);
	const res = await fetch(url, { headers: { "user-agent": "pi-free-bridge" }, signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
	writeFileSync(archive, Buffer.from(await res.arrayBuffer()));

	// The checksum is the point: without it this path would be trust-on-download.
	const sumsRes = await fetch(`${base}/checksums.txt`, { signal: AbortSignal.timeout(30_000) });
	if (!sumsRes.ok) throw new Error(`checksums.txt: HTTP ${sumsRes.status}`);
	const sums = await sumsRes.text();
	// Each line is "<sha256>  ./<dir>/<file>", so the name is matched by suffix.
	const expected = sums
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.find((parts) => parts[1]?.endsWith(name))?.[0];
	if (!expected) throw new Error(`no checksum for ${name} in checksums.txt`);
	const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
	if (actual !== expected) throw new Error(`checksum mismatch for ${name}: ${actual} != ${expected}`);
	console.error(`fetch-warp: ${name} verified (${tag})`);

	execFileSync("tar", ["-xf", archive, "-C", work], { stdio: "ignore", timeout: 60_000 });
	// The archive keeps the binary at its root or inside a single folder.
	let extracted = join(work, "warp-minimal");
	if (!existsSync(extracted)) {
		for (const entry of readdirSync(work)) {
			const candidate = join(work, entry, "warp-minimal");
			if (existsSync(candidate)) {
				extracted = candidate;
				break;
			}
		}
	}
	if (!existsSync(extracted)) throw new Error(`no warp-minimal inside ${name}`);

	const target = join(destination, "warp-minimal");
	mkdirSync(destination, { recursive: true });
	copyFileSync(extracted, target);
	rmSync(work, { recursive: true, force: true });
	console.error(`fetch-warp: ${tag} → ${target}`);
}

async function fromReleaseApi() {
	const asset = await findWarpAsset();
	if (!asset) throw new Error("no release asset for this platform");
	const installed = await installWarpBinary(asset, (line) => console.error(`fetch-warp: ${line}`));
	if (!installed) throw new Error("installer reported failure");
	const target = join(destination, "warp-minimal");
	mkdirSync(destination, { recursive: true });
	copyFileSync(installed, target);
	console.error(`fetch-warp: ${asset.tag} → ${target}`);
}

const pinned = process.env.WARP_MINIMAL_URL?.trim();
try {
	if (pinned) await fromPinnedUrl(pinned);
	else await fromReleaseApi();
} catch (err) {
	console.error(`fetch-warp: ${err.message}`);
	if (!pinned) {
		console.error("fetch-warp: set WARP_MINIMAL_URL to a release archive to skip the API");
	}
	process.exit(1);
}

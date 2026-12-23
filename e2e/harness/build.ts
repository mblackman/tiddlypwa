import { spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

const REQUIRED_ARTIFACTS = [
	'server/default_app/app.html.br',
	'server/default_app/app.html.meta.json',
	'server/default_app/sw.js.br',
	'server/default_app/sw.js.meta.json',
	'server/default_app/admin.js.br',
	'server/default_app/admin.js.meta.json',
	'server/default_app/admin.css.br',
	'server/default_app/admin.css.meta.json',
];

const SOURCE_PATHS = [
	'src',
	'plugins',
	'themes',
	'tiddlers',
	'tiddlywiki.info',
	'scripts/build_client.ts',
	'scripts/build_default_app.ts',
];

let pendingBuild: Promise<void> | null = null;

async function getNewestMtimeMs(targetPath: string): Promise<number> {
	let info;
	try {
		info = await stat(targetPath);
	} catch {
		return 0;
	}
	if (!info.isDirectory()) {
		return info.mtimeMs;
	}
	let newest = info.mtimeMs;
	const entries = await readdir(targetPath, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		if (entry.name.endsWith('.test.ts')) continue;
		const childMtime = await getNewestMtimeMs(path.join(targetPath, entry.name));
		if (childMtime > newest) newest = childMtime;
	}
	return newest;
}

async function getOldestArtifactMtimeMs(repoRoot: string): Promise<number | null> {
	let oldest = Number.POSITIVE_INFINITY;
	for (const rel of REQUIRED_ARTIFACTS) {
		try {
			const info = await stat(path.join(repoRoot, rel));
			if (info.mtimeMs < oldest) oldest = info.mtimeMs;
		} catch {
			return null;
		}
	}
	return Number.isFinite(oldest) ? oldest : null;
}

function runDenoBuildAll(repoRoot: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn('deno', ['task', 'build:all'], {
			cwd: repoRoot,
			stdio: 'inherit',
		});
		child.on('error', reject);
		child.on('exit', (code, signal) => {
			if (code === 0) {
				resolve();
			} else {
				reject(new Error(`deno task build:all failed (code=${code}, signal=${signal})`));
			}
		});
	});
}

export interface EnsureBuildOptions {
	force?: boolean;
	repoRoot?: string;
}

/**
 * Ensures `server/default_app/{app.html,sw.js}.{br,meta.json}` exist and are up to date.
 * Honors `E2E_SKIP_BUILD=1` (skip freshness check if artifacts exist) and
 * `E2E_FORCE_BUILD=1` (always rebuild).
 */
export async function ensureDefaultAppBuilt(options: EnsureBuildOptions = {}): Promise<void> {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const force = Boolean(options.force || process.env.E2E_FORCE_BUILD === '1');
	const skipFreshness = process.env.E2E_SKIP_BUILD === '1';

	const oldestArtifact = await getOldestArtifactMtimeMs(repoRoot);
	if (!force && oldestArtifact !== null) {
		if (skipFreshness) return;
		let newestSource = 0;
		for (const rel of SOURCE_PATHS) {
			const mtime = await getNewestMtimeMs(path.join(repoRoot, rel));
			if (mtime > newestSource) newestSource = mtime;
		}
		if (newestSource <= oldestArtifact) {
			return;
		}
	}

	if (!pendingBuild) {
		pendingBuild = runDenoBuildAll(repoRoot).finally(() => {
			pendingBuild = null;
		});
	}
	await pendingBuild;
}

import * as esbuild from 'esbuild';

const SRC_PLUGINS_ROOT = 'plugins';
const OUT_PLUGINS_ROOT = 'output/plugins';
const OUT_PLUGIN_DIR = `${OUT_PLUGINS_ROOT}/tiddlypwa`;
const OUT_ADMIN_DIR = 'output/admin';
const BUILD_WIKI_DIR = 'output/build-wiki';

interface BundleSpec {
	entry: string;
	outFile: string;
	title: string;
	moduleType?: string;
	format: 'iife' | 'cjs';
	globalName?: string;
	external?: string[];
}

const BUNDLES: BundleSpec[] = [
	{
		entry: 'src/client/entries/main.ts',
		outFile: `${OUT_PLUGIN_DIR}/main.js`,
		title: '$:/plugins/mblackman/tiddlypwa/main.js',
		moduleType: 'syncadaptor',
		format: 'cjs',
		external: ['$:*'],
	},
	{
		entry: 'src/client/entries/sw.ts',
		outFile: `${OUT_PLUGIN_DIR}/sw.js`,
		title: '$:/plugins/mblackman/tiddlypwa/sw.js',
		format: 'iife',
	},
	{
		entry: 'src/client/entries/preboot.ts',
		outFile: `${OUT_PLUGIN_DIR}/preboot.js`,
		title: '$:/plugins/mblackman/tiddlypwa/preboot.js',
		format: 'iife',
	},
	{
		entry: 'src/client/shared/capture_store.ts',
		outFile: `${OUT_PLUGIN_DIR}/capture_store.js`,
		title: '$:/plugins/mblackman/tiddlypwa/capture_store.js',
		moduleType: 'library',
		format: 'cjs',
		globalName: 'TiddlyPWACaptureStore',
	},
];

function makeTwHeader(title: string, moduleType?: string): string {
	const lines = [
		'/*\\',
		`title: ${title}`,
		'type: application/javascript',
	];
	if (moduleType) {
		lines.push(`module-type: ${moduleType}`);
	}
	lines.push('', 'Licensed under 0BSD, see license.tid.', 'Built from src/client/ via esbuild.', '\\*/');
	return lines.join('\n');
}

async function copyDirRecursive(srcDir: string, dstDir: string): Promise<void> {
	await Deno.mkdir(dstDir, { recursive: true });
	for await (const entry of Deno.readDir(srcDir)) {
		const srcPath = `${srcDir}/${entry.name}`;
		const dstPath = `${dstDir}/${entry.name}`;
		if (entry.isDirectory) {
			await copyDirRecursive(srcPath, dstPath);
		} else if (entry.isFile) {
			if (entry.name.endsWith('.test.ts')) continue;
			await Deno.copyFile(srcPath, dstPath);
		}
	}
}

async function prepareBuildWikiDir(): Promise<void> {
	await Deno.mkdir(BUILD_WIKI_DIR, { recursive: true });
	const rawInfo = JSON.parse(await Deno.readTextFile('tiddlywiki.info')) as {
		plugins?: string[];
		[key: string]: unknown;
	};
	const plugins = new Set(Array.isArray(rawInfo.plugins) ? rawInfo.plugins : []);
	plugins.add('tiddlypwa');
	plugins.add('web-app-manifest');
	const nextInfo = { ...rawInfo, plugins: Array.from(plugins) };
	await Deno.writeTextFile(`${BUILD_WIKI_DIR}/tiddlywiki.info`, JSON.stringify(nextInfo, null, 4) + '\n');

	const tiddlersLink = `${BUILD_WIKI_DIR}/tiddlers`;
	try {
		await Deno.remove(tiddlersLink, { recursive: true });
	} catch (_e) {
		// ignore if absent
	}
	await Deno.symlink(await Deno.realPath('tiddlers'), tiddlersLink, { type: 'dir' });
}

export async function buildClient(): Promise<void> {
	try {
		await Deno.remove(OUT_PLUGINS_ROOT, { recursive: true });
	} catch (_e) {
		// ignore if absent
	}
	await copyDirRecursive(SRC_PLUGINS_ROOT, OUT_PLUGINS_ROOT);
	await Deno.mkdir(OUT_ADMIN_DIR, { recursive: true });
	try {
		await Promise.all([
			...BUNDLES.map(async (spec) => {
				const footer = spec.globalName
					? {
						js:
							`if (typeof globalThis !== 'undefined' && typeof module !== 'undefined' && module.exports) { globalThis.${spec.globalName} = module.exports; }`,
					}
					: undefined;
				await esbuild.build({
					entryPoints: [spec.entry],
					outfile: spec.outFile,
					bundle: true,
					format: spec.format,
					target: ['es2022'],
					platform: 'browser',
					legalComments: 'none',
					banner: { js: makeTwHeader(spec.title, spec.moduleType) },
					...(spec.external ? { external: spec.external } : {}),
					...(footer ? { footer } : {}),
					...(spec.outFile.endsWith('/preboot.js') ? { charset: 'utf8' } : {}),
				});
				if (spec.outFile.endsWith('/preboot.js')) {
					const raw = await Deno.readTextFile(spec.outFile);
					if (raw.includes('</script>')) {
						await Deno.writeTextFile(spec.outFile, raw.replace(/<\/script>/gi, '<\\/script>'));
					}
				}
			}),
			esbuild.build({
				entryPoints: ['src/admin/main.ts'],
				outfile: `${OUT_ADMIN_DIR}/admin.js`,
				bundle: true,
				format: 'esm',
				target: ['es2022'],
				platform: 'browser',
				minify: true,
				legalComments: 'none',
			}),
			esbuild.build({
				entryPoints: ['src/admin/styles.css'],
				outfile: `${OUT_ADMIN_DIR}/admin.css`,
				bundle: true,
				minify: true,
				legalComments: 'none',
			}),
		]);
	} finally {
		await esbuild.stop();
	}
	await prepareBuildWikiDir();
}

if (import.meta.main) {
	await buildClient();
}

import { assert, assertEquals, assertExists } from '@std/assert';
import { encodeBase64Url } from '@std/encoding/base64url';
import * as argon from 'argon2ian';
import { TiddlyPWASyncApp } from './app.ts';
import { SQLiteDatastore } from './sqlite.ts';
import { createTestDeviceIdentity, postSignedRpc, registerTestDevice } from './test_device_helper.ts';

const ADMIN_PASSWORD = 'template-admin-password-1234';
const _saltBytes = crypto.getRandomValues(new Uint8Array(16));
const ADMIN_SALT = encodeBase64Url(_saltBytes);
const ADMIN_HASH = encodeBase64Url(argon.hash(new TextEncoder().encode(ADMIN_PASSWORD), _saltBytes));

function buildTwHtml(tiddlers: Array<Record<string, unknown>>): Uint8Array {
	const json = JSON.stringify(tiddlers).replace(/</g, '\\u003c');
	return new TextEncoder().encode(
		`<!doctype html><html><body><script class="tiddlywiki-tiddler-store" type="application/json">${json}</script></body></html>`,
	);
}

async function adminRpc(
	app: TiddlyPWASyncApp,
	op: string,
	extra: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const resp = await app.handle(
		new Request('http://localhost/api/admin/rpc', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ tiddlypwa: 1, op, atoken: ADMIN_PASSWORD, ...extra }),
		}),
	);
	const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: resp.status, body };
}

async function uploadTemplate(
	app: TiddlyPWASyncApp,
	opts: {
		filename: string;
		bytes: Uint8Array;
		name?: string;
		description?: string;
		setDefault?: boolean;
		templateId?: string;
		atoken?: string;
	},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const fd = new FormData();
	fd.set('atoken', opts.atoken ?? ADMIN_PASSWORD);
	fd.set('file', new File([opts.bytes as Uint8Array<ArrayBuffer>], opts.filename, { type: 'text/html' }));
	if (opts.name !== undefined) fd.set('name', opts.name);
	if (opts.description !== undefined) fd.set('description', opts.description);
	if (opts.setDefault) fd.set('setDefault', 'true');
	if (opts.templateId) fd.set('templateId', opts.templateId);
	const resp = await app.handle(
		new Request('http://localhost/api/admin/templates', {
			method: 'POST',
			body: fd,
		}),
	);
	const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: resp.status, body };
}

Deno.test('Template library CRUD, default selection, snapshot immutability, and authenticated seed fetch/consume', async () => {
	const ds = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(ds, ADMIN_SALT, ADMIN_HASH);
	try {
		// 1. Fresh instance defaults to 'empty'
		const initialList = await adminRpc(app, 'admin_template_list');
		assertEquals(initialList.status, 200);
		assertEquals(initialList.body.effectiveDefaultTemplateId, 'empty');
		assertEquals((initialList.body.templates as unknown[]).length, 0);

		const emptyWikiCreate = await adminRpc(app, 'create', { note: 'Plain Empty' });
		assertEquals(emptyWikiCreate.status, 201);
		assertEquals(emptyWikiCreate.body.templateId, 'empty');
		const emptyToken = emptyWikiCreate.body.token as string;
		const emptyHalf = emptyToken.slice(0, Math.floor(emptyToken.length / 2));
		const emptyBoot = await (await app.handle(new Request(`http://localhost/${emptyHalf}/bootstrap.json`))).json();
		assertEquals(emptyBoot.state, 'fresh');
		assertEquals(emptyBoot.hasPendingSeed, false);
		assertEquals(emptyBoot.pendingSeedMeta, null);

		// 2. Upload a base template and set as default
		const htmlV1 = buildTwHtml([
			{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
			{ title: '$:/SiteTitle', text: 'Starter V1' },
			{ title: 'Welcome', text: 'Hello from template v1' },
			{
				title: '$:/plugins/acme/demo',
				type: 'application/json',
				'plugin-type': 'plugin',
				version: '1.0.0',
				text: JSON.stringify({ tiddlers: { '$:/plugins/acme/demo/hi': { text: 'hi' } } }),
			},
		]);
		const up1 = await uploadTemplate(app, {
			filename: 'starter.html',
			bytes: htmlV1,
			name: 'Starter Kit',
			description: 'Standard notes setup',
			setDefault: true,
		});
		assertEquals(up1.status, 201);
		const tpl1 = up1.body.template as { templateId: string; tiddlerCount: number; pluginCount: number };
		assertExists(tpl1.templateId);
		assertEquals(tpl1.tiddlerCount, 3);
		assertEquals(tpl1.pluginCount, 1);
		assertEquals(up1.body.strippedCount, 1);
		assertEquals(up1.body.effectiveDefaultTemplateId, tpl1.templateId);

		// 3. Create wiki using implicit instance default -> receives pending seed snapshot
		const seededCreate = await adminRpc(app, 'create', { note: 'Seeded Wiki' });
		assertEquals(seededCreate.status, 201);
		assertEquals(seededCreate.body.templateId, tpl1.templateId);
		const seededToken = seededCreate.body.token as string;
		const seededHalf = seededToken.slice(0, Math.floor(seededToken.length / 2));

		// 4. Create wiki explicitly overriding to 'empty' -> no pending seed
		const overrideCreate = await adminRpc(app, 'create', { note: 'Explicit Empty', templateId: 'empty' });
		assertEquals(overrideCreate.status, 201);
		assertEquals(overrideCreate.body.templateId, 'empty');
		const overrideToken = overrideCreate.body.token as string;
		assertEquals(ds.getPendingWikiSeedMeta(overrideToken), undefined);

		// 5. Delete the template from library -> already-created fresh wiki retains its immutable snapshot!
		const delRes = await adminRpc(app, 'admin_template_delete', { templateId: tpl1.templateId });
		assertEquals(delRes.status, 200);
		assertEquals(delRes.body.effectiveDefaultTemplateId, 'empty');

		const seededBoot = await (await app.handle(new Request(`http://localhost/${seededHalf}/bootstrap.json`))).json();
		assertEquals(seededBoot.state, 'fresh');
		assertEquals(seededBoot.hasPendingSeed, true);
		assertEquals(seededBoot.pendingSeedMeta.templateName, 'Starter Kit');
		assertEquals(seededBoot.pendingSeedMeta.tiddlerCount, 3);
		assertEquals(seededBoot.pendingSeedMeta.pluginCount, 1);

		// 6. Register device & fetch seed via authenticated PoP RPC
		const device = await createTestDeviceIdentity('seed-dev-01');
		const authcode = 'fresh-wiki-authcode-123456';
		await registerTestDevice(app, seededToken, authcode, device);

		const seedResp = await postSignedRpc(app, device, {
			token: seededToken,
			authcode,
			op: 'get_wiki_seed',
		});
		assertEquals(seedResp.status, 200);
		const seedData = (await seedResp.json()) as {
			hasSeed: boolean;
			templateName: string;
			sha256: string;
			tiddlers: Array<Record<string, string>>;
		};
		assertEquals(seedData.hasSeed, true);
		assertEquals(seedData.templateName, 'Starter Kit');
		assertEquals(seedData.tiddlers.length, 3);
		assert(seedData.tiddlers.some((t) => t.title === 'Welcome' && t.text === 'Hello from template v1'));

		// 7. Consume seed -> purged from server, subsequent fetch returns hasSeed: false
		const consumeResp = await postSignedRpc(app, device, {
			token: seededToken,
			authcode,
			op: 'consume_wiki_seed',
			sha256: seedData.sha256,
		});
		assertEquals(consumeResp.status, 200);
		const consumeData = (await consumeResp.json()) as { ok: boolean; consumed: boolean };
		assertEquals(consumeData.consumed, true);

		const secondFetch = await postSignedRpc(app, device, {
			token: seededToken,
			authcode,
			op: 'get_wiki_seed',
		});
		const secondData = (await secondFetch.json()) as { hasSeed: boolean; tiddlers: unknown[] };
		assertEquals(secondData.hasSeed, false);
		assertEquals(secondData.tiddlers.length, 0);
	} finally {
		app.shutdown();
		ds.close();
	}
});

Deno.test('BASE_TEMPLATE_PATH env template acts as default until explicitly overridden by admin', async () => {
	const tmpFile = await Deno.makeTempFile({ prefix: 'tiddlypwa-env-tpl-', suffix: '.html' });
	try {
		await Deno.writeFile(
			tmpFile,
			buildTwHtml([
				{ title: '$:/SiteTitle', text: 'Env Starter' },
				{ title: 'EnvNote', text: 'Loaded from disk' },
			]),
		);
		const ds = new SQLiteDatastore(':memory:');
		const app = new TiddlyPWASyncApp(ds, ADMIN_SALT, ADMIN_HASH);
		try {
			await app.loadEnvBaseTemplate(tmpFile);

			const listRes = await adminRpc(app, 'admin_template_list');
			assertEquals(listRes.body.effectiveDefaultTemplateId, 'env:default');
			assertExists(listRes.body.envTemplate);

			const createRes = await adminRpc(app, 'create', { note: 'From Env' });
			assertEquals(createRes.status, 201);
			assertEquals(createRes.body.templateId, 'env:default');
			const seedMeta = ds.getPendingWikiSeedMeta(createRes.body.token as string);
			assertExists(seedMeta);
			assertEquals(seedMeta.tiddlerCount, 2);

			// Admin explicitly overrides default back to 'empty'
			const resetRes = await adminRpc(app, 'admin_template_set_default', { templateId: 'empty' });
			assertEquals(resetRes.status, 200);
			assertEquals(resetRes.body.effectiveDefaultTemplateId, 'empty');

			const createEmpty = await adminRpc(app, 'create', { note: 'After Reset' });
			assertEquals(createEmpty.body.templateId, 'empty');
			assertEquals(ds.getPendingWikiSeedMeta(createEmpty.body.token as string), undefined);
		} finally {
			app.shutdown();
			ds.close();
		}
	} finally {
		await Deno.remove(tmpFile).catch(() => {});
	}
});

Deno.test('Template upload rejects encrypted HTML and unauthorized requests', async () => {
	const ds = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(ds, ADMIN_SALT, ADMIN_HASH);
	try {
		const badAuth = await uploadTemplate(app, {
			filename: 'starter.html',
			bytes: buildTwHtml([{ title: 'Hello', text: 'World' }]),
			atoken: 'wrong-password',
		});
		assertEquals(badAuth.status, 401);

		const encBytes = new TextEncoder().encode(
			'<html><body><pre id="encryptedStoreArea">{"iv":"a","ct":"b"}</pre></body></html>',
		);
		const encResp = await uploadTemplate(app, {
			filename: 'enc.html',
			bytes: encBytes,
			name: 'Encrypted',
		});
		assertEquals(encResp.status, 400);
		assertEquals(encResp.body.error, 'ETEMPLATEENCRYPTED');
	} finally {
		app.shutdown();
		ds.close();
	}
});

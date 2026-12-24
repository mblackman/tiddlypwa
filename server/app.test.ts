// deno-lint-ignore-file no-explicit-any
import { brotliDecompressSync } from 'node:zlib';
import { assert, assertEquals } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { SQLiteDatastore } from './sqlite.ts';
import { PREAUTH_MAX_BODY_BYTES, TiddlyPWASyncApp } from './app.ts';
import { attachRequestProofMeta, computeBodySha256B64Url } from './device_proof.ts';
import { AdminAuthGuard } from './routes/admin.ts';
import { IpWindowRateLimiter, type ServerContext } from './routes/context.ts';
import { PairingIpRateLimiter } from './routes/pairing.ts';
import {
	buildTestDeviceHeaders,
	createTestDeviceIdentity,
	postSignedRpc,
	registerTestDevice,
} from './test_device_helper.ts';

const app = new TiddlyPWASyncApp(
	new SQLiteDatastore(),
	'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
	'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
);
await app.loadDefaultApp();

const TEST_DEV = await createTestDeviceIdentity('dev_app_test_01');

const api = (data: any) =>
	app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		}),
	).then((x) => x.json());

const adminApi = (data: any) =>
	app.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		}),
	).then((x) => x.json());

const apiWithDev = (data: any) => postSignedRpc(app, TEST_DEV, data).then((x) => x.json());

const _page = (path: string) => app.handle(new Request('http://example.com/' + path));

const createWiki = async (authcode = 'test') => {
	const token = (await adminApi({ op: 'create', atoken: 'test' }).then((x) => x.token)) as string;
	await registerTestDevice(app, token, authcode, TEST_DEV);
	return token;
};
const deleteWiki = (token: string) => adminApi({ op: 'delete', atoken: 'test', token });

type tidjson = {
	thash: string;
	iv?: string;
	ct?: string;
	sbiv?: string;
	sbct?: string;
	mtime?: Date;
	deleted?: boolean;
	baseSeq?: number | null;
	baseMtime?: Date | null;
};
const syncPush = (token: string, authcode: string, changes: Array<tidjson>) =>
	apiWithDev({ op: 'sync_push', token, authcode, changes });
const syncPull = (token: string, authcode: string, sinceSeq = 0, extra: Record<string, unknown> = {}) =>
	apiWithDev({ op: 'sync_pull', token, authcode, sinceSeq, ...extra });

Deno.test('basic syncing works', async () => {
	const tok = await createWiki();
	const testIv = 'QUFBQUFBQUFBQUFB';
	// Basic write, with and without an mtime
	const res = await syncPush(tok, 'test', [
		{ thash: 'T3dP', iv: testIv, ct: '1111' },
		{ thash: 'VXdV', iv: testIv, ct: '11111111', mtime: new Date(69) },
	]);
	assertEquals(res.conflicts, []);
	assertEquals(res.headSeq, 2);
	assertEquals(res.committed.length, 2);
	const t3mtime = res.committed[0].mtime;
	const vxmtime = res.committed[1].mtime;

	// Wrong authtok
	assertEquals(await syncPull(tok, 'wrong', 0), { error: 'EAUTH' });
	// Basic reads
	const expectedDefaultEtag = app.defaultAppFiles.get('app.html')
		? `"${app.defaultAppFiles.get('app.html')!.etag}-x"`
		: null;
	const readRes = await syncPull(tok, 'test', 0);
	assertEquals(readRes.appEtag, expectedDefaultEtag);
	assertEquals(readRes.headSeq, 2);
	assertEquals(readRes.nextSeq, 2);
	assertEquals(readRes.hasMore, false);
	assertEquals(readRes.changes.length, 2);
	assertEquals(readRes.changes.find((c: any) => c.thash === 'T3dP'), {
		thash: 'T3dP',
		iv: testIv,
		ct: '1111',
		sbiv: null,
		sbct: null,
		hasBlob: false,
		blobSize: 0,
		mtime: t3mtime,
		deleted: false,
		serverSeq: 1,
	});
	assertEquals(readRes.changes.find((c: any) => c.thash === 'VXdV'), {
		thash: 'VXdV',
		iv: testIv,
		ct: '11111111',
		sbiv: null,
		sbct: null,
		hasBlob: false,
		blobSize: 0,
		mtime: vxmtime,
		deleted: false,
		serverSeq: 2,
	});

	const readDelta = await syncPull(tok, 'test', 1);
	assertEquals(readDelta.changes.length, 1);
	assertEquals(readDelta.changes[0].thash, 'VXdV');
	await deleteWiki(tok);
});

Deno.test('syncing a ton of tiddlers works', async () => {
	const tok = await createWiki();
	const writeRes = await syncPush(
		tok,
		'test',
		[...Array(20).keys()].map((_, i) => ({ thash: btoa(i.toString()), iv: 'QUFBQUFBQUFBQUFB', ct: 'T3dp' })),
	);
	assertEquals(writeRes.conflicts, []);
	assertEquals(writeRes.committed?.length, 20);
	assertEquals(writeRes.headSeq, 20);

	const readRes = await syncPull(tok, 'test', 0);
	assertEquals(readRes.changes.length, 20);
	await deleteWiki(tok);
});

Deno.test('storing large data works', async () => {
	const tok = await createWiki();
	const bigdata = Array(5592407).join('A') + '==';
	const writeRes = await syncPush(tok, 'test', [{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: bigdata }]);
	assertEquals(writeRes.conflicts, []);
	assertEquals(writeRes.committed?.length, 1);

	const readRes = await syncPull(tok, 'test', 0);
	assertEquals(readRes.changes.length, 1);
	await deleteWiki(tok);
});

Deno.test('multi-tenant isolation with identical thash', async () => {
	const tok1 = await createWiki();
	const tok2 = await createWiki();
	const sharedThash = 'VGVzdFRpZGRsZXI='; // Base64 for 'TestTiddler'
	const time1 = new Date(1000);
	const time2 = new Date(2000);

	// Sync identical thash with different content to tok1
	const w1 = await syncPush(tok1, 'test', [
		{ thash: sharedThash, iv: 'QUFBQUFBQUFBQUFB', ct: 'd2lraTExMTE=', mtime: time1 },
	]);
	assertEquals(w1.committed.length, 1);

	// Sync identical thash with different content to tok2
	const w2 = await syncPush(tok2, 'test', [
		{ thash: sharedThash, iv: 'QUFBQUFBQUFBQUFB', ct: 'd2lraTIyMjI=', mtime: time2 },
	]);
	assertEquals(w2.committed.length, 1);

	// Verify tok1 receives only its own data
	const res1 = await syncPull(tok1, 'test', 0);
	assertEquals(res1.changes.length, 1);
	assertEquals(res1.changes[0].thash, sharedThash);
	assertEquals(res1.changes[0].ct, 'd2lraTExMTE=');

	// Verify tok2 receives only its own data
	const res2 = await syncPull(tok2, 'test', 0);
	assertEquals(res2.changes.length, 1);
	assertEquals(res2.changes[0].thash, sharedThash);
	assertEquals(res2.changes[0].ct, 'd2lraTIyMjI=');

	// Deleting tok1 should not affect tok2's tiddler
	await deleteWiki(tok1);
	const res2AfterDelete = await syncPull(tok2, 'test', 0);
	assertEquals(res2AfterDelete.changes.length, 1);
	assertEquals(res2AfterDelete.changes[0].ct, 'd2lraTIyMjI=');

	await deleteWiki(tok2);
});

Deno.test('schema migration from version 1 to 2 preserves data and allows multi-tenancy', () => {
	// Create an in-memory DB and manually set up v1 schema
	const ds = new SQLiteDatastore();
	// Reset DB to test migration specifically
	ds.execute('PRAGMA foreign_keys = OFF;');
	ds.execute('DROP TABLE IF EXISTS tiddlers;');
	ds.execute('DROP TABLE IF EXISTS wikifiles;');
	ds.execute('DROP TABLE IF EXISTS files;');
	ds.execute('DROP TABLE IF EXISTS wikis;');

	ds.execute(`
		CREATE TABLE wikis (
			token TEXT PRIMARY KEY NOT NULL,
			authcode TEXT,
			salt TEXT,
			note TEXT
		) STRICT;
		CREATE TABLE files (
			etag BLOB PRIMARY KEY NOT NULL,
			rawsize INTEGER NOT NULL,
			ctype TEXT NOT NULL,
			body BLOB NOT NULL
		) STRICT;
		CREATE TABLE wikifiles (
			token TEXT NOT NULL,
			etag BLOB NOT NULL,
			name TEXT NOT NULL,
			FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
			FOREIGN KEY(etag) REFERENCES files(etag),
			PRIMARY KEY (token, name)
		) STRICT;
		CREATE TABLE tiddlers (
			thash BLOB PRIMARY KEY NOT NULL,
			iv BLOB,
			ct BLOB,
			sbiv BLOB,
			sbct BLOB,
			mtime INTEGER NOT NULL,
			deleted INTEGER NOT NULL DEFAULT 0,
			token TEXT NOT NULL,
			FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
		) STRICT;
		PRAGMA user_version = 1;
		PRAGMA foreign_keys = ON;
	`);

	// Insert v1 data
	ds.createWiki('wiki1');
	const testHash = new Uint8Array([1, 2, 3, 4]);
	const testCt = new Uint8Array([5, 6, 7, 8]);
	ds.query(
		'INSERT INTO tiddlers (thash, ct, mtime, deleted, token) VALUES (:thash, :ct, :mtime, :deleted, :token)',
		{ thash: testHash, ct: testCt, mtime: 1234567, deleted: 0, token: 'wiki1' },
	);

	// Run migration
	ds.migrate();

	// Verify user_version is now 15
	const ver = ds.query('PRAGMA user_version')[0][0] as number;
	assertEquals(ver, 15);

	// Verify migrated row exists
	const rows = ds.tiddlersChangedSinceSeq('wiki1', 0, Number.MAX_SAFE_INTEGER, 100);
	assertEquals(rows.length, 1);
	assertEquals(rows[0].thash, testHash);
	assertEquals(rows[0].ct, testCt);

	// Verify multi-tenant insert on v2 now works for another wiki with the SAME thash
	ds.createWiki('wiki2');
	const testCt2 = new Uint8Array([9, 10, 11, 12]);
	ds.upsertTiddler('wiki2', {
		thash: testHash,
		ct: testCt2,
		mtime: new Date(2345678),
		deleted: false,
	});

	const wiki2Rows = ds.tiddlersChangedSinceSeq('wiki2', 0, Number.MAX_SAFE_INTEGER, 100);
	assertEquals(wiki2Rows.length, 1);
	assertEquals(wiki2Rows[0].ct, testCt2);
});

Deno.test('exact token prefix matching and wildcard rejection', async () => {
	const ds = new SQLiteDatastore();
	const testApp = new TiddlyPWASyncApp(
		ds,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	// Create wiki with uppercase and underscores
	const tok = 'ABCdef_ghi_jkl_mno_pqr_stu_vwx_yz_1234567890';
	ds.createWiki(tok, 'Test Wiki');

	// Substring match with exact halftoken casing matches
	const exactPrefix = tok.slice(0, Math.floor(tok.length / 2));
	const matchExact = await testApp.handle(new Request(`http://example.com/${exactPrefix}/bootstrap.json`));
	assertEquals(matchExact.status, 200);

	// Underscore wildcards (21 underscores) must NOT match
	const wildcardResp = await testApp.handle(new Request('http://example.com/_____________________/bootstrap.json'));
	assertEquals(wildcardResp.status, 404);

	// Case sensitivity: lowercase must NOT match uppercase
	const lowerPrefix = exactPrefix.toLowerCase();
	const caseMismatch = await testApp.handle(new Request(`http://example.com/${lowerPrefix}/bootstrap.json`));
	assertEquals(caseMismatch.status, 404);

	// Disallowed characters like % must be rejected with 404
	const percentPrefix = '%%%%%%%%%%%%%%%%%%%%%';
	const percentResp = await testApp.handle(new Request(`http://example.com/${percentPrefix}/bootstrap.json`));
	assertEquals(percentResp.status, 404);
});

Deno.test('invalid Date handling in sync_push rejects cleanly with EPROTO', async () => {
	const tok = await createWiki();
	const resp = await postSignedRpc(app, TEST_DEV, {
		op: 'sync_push',
		token: tok,
		authcode: 'test',
		changes: [{ thash: 'T3dP', ct: '1111', mtime: 'not-a-valid-date' }],
	});
	assertEquals(resp.status, 400);
	const body = await resp.json();
	assertEquals(body, { error: 'EPROTO' });
	await deleteWiki(tok);
});

Deno.test('malformed JSON and invalid requests return 400 EPROTO', async () => {
	// Malformed JSON body
	const malformedResp = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: 'not-valid-json{',
		}),
	);
	assertEquals(malformedResp.status, 400);
	assertEquals(await malformedResp.json(), { error: 'EPROTO' });

	// Bad GET to /tid.dly without op=monitor returns 400
	const badGetResp = await app.handle(new Request('http://example.com/tid.dly'));
	assertEquals(badGetResp.status, 400);
	assertEquals(await badGetResp.json(), { error: 'EPROTO' });
});

Deno.test('homePage Content-Length matches exact UTF-8 byte length', async () => {
	const resp = await app.handle(new Request('http://example.com/'));
	assertEquals(resp.status, 200);
	const text = await resp.text();
	const actualBytes = new TextEncoder().encode(text).length;
	assertEquals(Number(resp.headers.get('content-length')), actualBytes);
});

Deno.test('basepath routing works with sub-paths', async () => {
	const baseApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'/mywiki',
	);

	// Home page under /mywiki
	const homeResp = await baseApp.handle(new Request('http://example.com/mywiki/'));
	assertEquals(homeResp.status, 200);

	// Home page under /mywiki (no trailing slash)
	const homeNoSlashResp = await baseApp.handle(new Request('http://example.com/mywiki'));
	assertEquals(homeNoSlashResp.status, 200);

	// Admin API endpoint under /mywiki/api/admin/rpc
	const apiResp = await baseApp.handle(
		new Request('http://example.com/mywiki/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'test' }),
		}),
	);
	assertEquals(apiResp.status, 200);
	const listData = await apiResp.json();
	assertEquals(Array.isArray(listData.wikis), true);
});

Deno.test('concurrent writes with stale baseSeq trigger conflict and return canonical serverRow', async () => {
	const tok = await createWiki();
	const sharedThash = 'RG9jdW1lbnQ='; // 'Document'
	const testIv = 'QUFBQUFBQUFBQUFB';

	// Initial commit: V0
	const initRes = await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'dmVyc2lvbjA=', baseSeq: null },
	]);
	const seq0 = initRes.committed[0].serverSeq;

	// Device A updates Document to V1
	const devARes = await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'dmVyc2lvbjE=', baseSeq: seq0 },
	]);
	const seq1 = devARes.committed[0].serverSeq;

	// Device B concurrently attempts to update Document to V2 based on V0 (baseSeq = seq0)
	const devBRes = await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'dmVyc2lvbjI=', baseSeq: seq0 },
	]);
	assertEquals(devBRes.committed.length, 0);
	assertEquals(devBRes.conflicts.length, 1);
	assertEquals(devBRes.conflicts[0].thash, sharedThash);
	assertEquals(devBRes.conflicts[0].serverRow.ct, 'dmVyc2lvbjE=');
	assertEquals(devBRes.conflicts[0].serverRow.serverSeq, seq1);

	// Verify server SQLite still holds Device A's version (V1)
	const verifyRes = await syncPull(tok, 'test', 0);
	assertEquals(verifyRes.changes.length, 1);
	assertEquals(verifyRes.changes[0].ct, 'dmVyc2lvbjE=');

	// Device B resolves conflict and syncs V3 based on Device A's V1 (baseSeq = seq1)
	const devBResolved = await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'dmVyc2lvbjM=', baseSeq: seq1 },
	]);
	assertEquals(devBResolved.conflicts, []);
	assertEquals(devBResolved.committed.length, 1);

	// Verify server now has V3
	const finalRes = await syncPull(tok, 'test', seq1);
	assertEquals(finalRes.changes.length, 1);
	assertEquals(finalRes.changes[0].ct, 'dmVyc2lvbjM=');

	await deleteWiki(tok);
});

Deno.test('fallback conflict detection without baseSeq/baseMtime protects against older writes', async () => {
	const tok = await createWiki();
	const sharedThash = 'VGVzdERvYw==';
	const testIv = 'QUFBQUFBQUFBQUFB';
	const time1 = new Date(2000);
	const olderTime = new Date(1500);

	// Commit newer version
	await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'bmV3ZXI=', mtime: time1 },
	]);

	// Attempt to overwrite with older timestamp and no baseSeq/baseMtime
	const staleRes = await syncPush(tok, 'test', [
		{ thash: sharedThash, iv: testIv, ct: 'b2xkZXI=', mtime: olderTime },
	]);
	assertEquals(staleRes.conflicts.length, 1);
	assertEquals(staleRes.conflicts[0].thash, sharedThash);
	assertEquals(staleRes.conflicts[0].serverRow.ct, 'bmV3ZXI=');

	await deleteWiki(tok);
});

Deno.test('wiki asset serving: Brotli encoding and fallback decompression', async () => {
	const tok = await createWiki();
	const prefix = tok.slice(0, tok.length / 2) + '/';

	// 1. Request with Accept-Encoding: br (like Firefox)
	const brReq = new Request(`http://example.com/${prefix}app.html`, {
		headers: { 'Accept-Encoding': 'gzip, deflate, br, zstd' },
	});
	const brResp = await app.handle(brReq);
	assertEquals(brResp.status, 200);
	assertEquals(brResp.headers.get('content-encoding'), 'br');
	const brBytes = new Uint8Array(await brResp.arrayBuffer());
	const decompressed = new TextDecoder().decode(brotliDecompressSync(brBytes));
	assertEquals(decompressed.includes('$:/plugins/mblackman/tiddlypwa'), true);

	// 2. Request without br (fallback to uncompressed)
	const noBrReq = new Request(`http://example.com/${prefix}app.html`, {
		headers: { 'Accept-Encoding': 'gzip, deflate' },
	});
	const noBrResp = await app.handle(noBrReq);
	assertEquals(noBrResp.status, 200);
	assertEquals(noBrResp.headers.get('content-encoding'), null);
	const rawText = await noBrResp.text();
	assertEquals(rawText, decompressed);

	await deleteWiki(tok);
});

Deno.test('wiki asset serving: unseeded wiki falls back to bundled default app', async () => {
	const tok = await createWiki();
	const prefix = tok.slice(0, tok.length / 2);

	// 1. Request app.html with br
	const brReq = new Request(`http://example.com/${prefix}/app.html`, {
		headers: { 'Accept-Encoding': 'gzip, deflate, br' },
	});
	const brResp = await app.handle(brReq);
	if (brResp.status === 404) {
		console.log('BRRESP 404!', await brResp.clone().text());
	}
	assertEquals(brResp.status, 200);
	assertEquals(brResp.headers.get('content-encoding'), 'br');
	const brBytes = new Uint8Array(await brResp.arrayBuffer());
	const decompressed = brotliDecompressSync(brBytes);
	const text = new TextDecoder().decode(decompressed);
	assertEquals(text.includes('$:/plugins/mblackman/tiddlypwa'), true);

	// 2. Request sw.js
	const swReq = new Request(`http://example.com/${prefix}/sw.js`);
	const swResp = await app.handle(swReq);
	assertEquals(swResp.status, 200);
	const swText = await swResp.text();
	assertEquals(swText.includes('$:/plugins/mblackman/tiddlypwa/sw.js'), true);

	// 3. ETag 304 caching
	const etag = brResp.headers.get('etag');
	const cacheReq = new Request(`http://example.com/${prefix}/app.html`, {
		headers: { 'Accept-Encoding': 'gzip, deflate, br', 'If-None-Match': etag! },
	});
	const cacheResp = await app.handle(cacheReq);
	assertEquals(cacheResp.status, 304);

	await deleteWiki(tok);
});

Deno.test('P0-2: op verify_auth validates authcode without creating tiddlers', async () => {
	const tok = await adminApi({ op: 'create', atoken: 'test' }).then((x) => x.token as string);

	// Before any authcode is stored on server, verify_auth reports hasAuthcode: false, pairingRequired: false
	const freshRes = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'first-code' }),
		}),
	);
	assertEquals(freshRes.status, 200);
	assertEquals(await freshRes.json(), {
		ok: true,
		hasAuthcode: false,
		deviceRegistered: false,
		pairingRequired: false,
	});

	// bootstrap.json reports pairingRequired: false while 0 active devices exist
	const halftoken = tok.slice(0, tok.length / 2);
	const freshBoot = await app.handle(new Request(`http://example.com/${halftoken}/bootstrap.json`));
	assertEquals(freshBoot.status, 200);
	assertEquals((await freshBoot.json()).pairingRequired, false);

	// Register device and bind authcode via sync
	await registerTestDevice(app, tok, 'real-authcode', TEST_DEV);
	await syncPull(tok, 'real-authcode', 0);

	// bootstrap.json now reports pairingRequired: true and admin list reports activeDeviceCount: 1
	const activeBoot = await app.handle(new Request(`http://example.com/${halftoken}/bootstrap.json`));
	assertEquals(activeBoot.status, 200);
	assertEquals((await activeBoot.json()).pairingRequired, true);
	const listRes = await adminApi({ op: 'list', atoken: 'test' });
	const listedWiki = (listRes.wikis as Array<{ token: string; activeDeviceCount?: number }>).find((w) =>
		w.token === tok
	);
	assertEquals(listedWiki?.activeDeviceCount, 1);

	// Matching authcode without device proof succeeds and reports pairingRequired: true
	const okRes = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'real-authcode' }),
		}),
	);
	assertEquals(okRes.status, 200);
	assertEquals(await okRes.json(), {
		ok: true,
		hasAuthcode: true,
		deviceRegistered: false,
		pairingRequired: true,
	});

	// Matching authcode WITH registered device proof reports deviceRegistered: true, pairingRequired: false
	const verifyBody = JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'real-authcode' });
	const { headers: signedHeaders } = await buildTestDeviceHeaders(TEST_DEV, {
		method: 'POST',
		pathname: '/tid.dly',
		op: 'verify_auth',
		bodyStr: verifyBody,
	});
	const registeredRes = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			headers: signedHeaders,
			body: verifyBody,
		}),
	);
	assertEquals(registeredRes.status, 200);
	assertEquals(await registeredRes.json(), {
		ok: true,
		hasAuthcode: true,
		deviceRegistered: true,
		pairingRequired: false,
	});

	// Wrong authcode is rejected with 401 EAUTH
	const badRes = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'wrong-authcode' }),
		}),
	);
	assertEquals(badRes.status, 401);
	assertEquals(await badRes.json(), { error: 'EAUTH' });

	await deleteWiki(tok);
});

Deno.test('Piece 3: admin homePage includes viewport meta, strict CSP, static assets, #token links, and no ?token= links', async () => {
	const resp = await app.handle(new Request('http://example.com/'));
	assertEquals(resp.status, 200);
	const csp = resp.headers.get('content-security-policy') || '';
	assertEquals(csp.includes("'unsafe-inline'"), false);
	assertEquals(csp.includes("style-src 'self'"), true);
	const html = await resp.text();
	assertEquals(html.includes('<meta name="viewport"'), true);
	assertEquals(html.includes('/admin/app.css'), true);
	assertEquals(html.includes('/admin/app.js'), true);

	const jsResp = await app.handle(new Request('http://example.com/admin/app.js'));
	assertEquals(jsResp.status, 200);
	const jsText = await jsResp.text();
	assertEquals(jsText.includes('#token='), true);
	assertEquals(jsText.includes('?token='), false);

	const cssResp = await app.handle(new Request('http://example.com/admin/app.css'));
	assertEquals(cssResp.status, 200);
	const cssText = await cssResp.text();
	assertEquals(cssText.includes('color-scheme'), true);
});

Deno.test('P1-6: admin authentication rate-limits repeated failed attempts per IP with 429 ERATELIMIT', async () => {
	const rlApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ trustProxy: true, adminHost: 'example.com' },
	);
	const badReq = (ip: string, atoken = 'wrong') =>
		rlApp.handle(
			new Request('http://example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'x-forwarded-for': ip },
				body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken }),
			}),
		);

	for (let i = 0; i < 5; i++) {
		const res = await badReq('198.51.100.10');
		assertEquals(res.status, 401);
	}
	const locked = await badReq('198.51.100.10');
	assertEquals(locked.status, 429);
	assertEquals(locked.headers.has('retry-after'), true);
	assertEquals(await locked.json(), { error: 'ERATELIMIT' });

	// Different IP is still allowed and valid auth succeeds
	const otherOk = await badReq('198.51.100.11', 'test');
	assertEquals(otherOk.status, 200);
});

Deno.test('Batch 1 security: retired uploadapp/uploadplugins return EPROTO, COOP/noopener/no-store headers', async () => {
	const defaultApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	const { token: tok1 } = await defaultApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'create', atoken: 'test' }),
		}),
	).then((r) => r.json());
	for (const retiredOp of ['uploadapp', 'uploadplugins', 'monitor_ticket']) {
		const resp = await defaultApp.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: retiredOp,
					token: tok1,
					authcode: 'abc',
				}),
			}),
		);
		assertEquals(resp.status, 400);
		assertEquals(await resp.json(), { error: 'EPROTO' });
	}

	// Security headers on admin homepage, admin bundle, and bootstrap.json
	const homeResp = await defaultApp.handle(new Request('http://example.com/'));
	assertEquals(homeResp.headers.get('cross-origin-opener-policy'), 'same-origin');
	assertEquals(homeResp.headers.get('referrer-policy'), 'no-referrer');
	const homeHtml = await homeResp.text();
	assertEquals(homeHtml.includes('noopener noreferrer'), true);
	const adminJsResp = await defaultApp.handle(new Request('http://example.com/admin/app.js'));
	assertEquals(adminJsResp.status, 200);
	const adminJs = await adminJsResp.text();
	assertEquals(adminJs.includes('noopener,noreferrer'), true);

	const half = tok1.slice(0, Math.floor(tok1.length / 2));
	const bootResp = await defaultApp.handle(new Request(`http://example.com/${half}/bootstrap.json`));
	assertEquals(bootResp.headers.get('cache-control'), 'no-store');
});

Deno.test('Batch 2 reauth & auth validation: reauth clears salt/watcher_pubkey/watchers and rejects empty authcode & duplicate thash', async () => {
	const db = new SQLiteDatastore();
	const testApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	const { token } = await testApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'create', atoken: 'test' }),
		}),
	).then((r) => r.json());
	const half = token.slice(0, Math.floor(token.length / 2));

	// Reject empty authcode
	const emptyAuth = await testApp.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync_pull',
				token,
				authcode: '',
				sinceSeq: 0,
			}),
		}),
	);
	assertEquals(emptyAuth.status, 400);
	assertEquals(await emptyAuth.json(), { error: 'EPROTO' });

	// Reject duplicate thash in single sync_push batch
	await registerTestDevice(testApp, token, 'auth-one', TEST_DEV);
	const dupRes = await postSignedRpc(testApp, TEST_DEV, {
		op: 'sync_push',
		token,
		authcode: 'auth-one',
		salt: 'c2FsdDE=',
		changes: [
			{ thash: 'T3dP', ct: '1111', baseSeq: null },
			{ thash: 'T3dP', ct: '2222', baseSeq: null },
		],
	});
	assertEquals(dupRes.status, 400);
	assertEquals(await dupRes.json(), { error: 'EPROTO' });

	// Initial pairing sets authcode and salt
	await postSignedRpc(testApp, TEST_DEV, {
		op: 'sync_pull',
		token,
		authcode: 'auth-one',
		salt: 'c2FsdDE=',
		sinceSeq: 0,
	}).then((r) => r.json());

	db.updateWikiWatcherPubKey(token, 'pubkey1');
	db.upsertWatcherModule({
		token,
		watcher_id: 'w1',
		code_hash: 'h1',
		code_source: 'export async function evaluate() { return []; }',
		allowed_hosts: 'example.com',
		schedule_cron: '0 * * * *',
		timezone: 'UTC',
		watched_items: '[]',
		signature: 'sig1',
	});

	const bootBefore = await testApp.handle(new Request(`http://example.com/${half}/bootstrap.json`)).then((r) =>
		r.json()
	);
	assertEquals(bootBefore.state, 'existing');
	assertEquals(bootBefore.salt, 'c2FsdDE=');

	// Reauth clears authcode, salt, watcher_pubkey, and watcher_modules (and wiki_devices)
	// and mints a one-time re-enrollment pairing ticket
	const reauthResp = await testApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'reauth', atoken: 'test', token }),
		}),
	);
	assertEquals(reauthResp.status, 200);
	assertEquals(reauthResp.headers.get('cache-control'), 'no-store');
	const reauthData = await reauthResp.json();
	assertEquals(typeof reauthData.ticket, 'string');
	assertEquals(typeof reauthData.expiresAt, 'number');
	assertEquals(db.listWatcherModules(token).length, 0);

	const bootCleared = await testApp.handle(new Request(`http://example.com/${half}/bootstrap.json`)).then((r) =>
		r.json()
	);
	assertEquals(bootCleared.state, 'fresh');
	assertEquals(bootCleared.salt, null);

	// Re-registering without the reauth pairing ticket is rejected with 403 EPAIRINGREQUIRED
	const ticketlessReg = await postSignedRpc(testApp, TEST_DEV, {
		op: 'device_register',
		token,
		authcode: 'auth-two',
		deviceId: TEST_DEV.deviceId,
		publicKey: TEST_DEV.publicKey,
		vaultAdminKey: TEST_DEV.vaultAdminKey,
	});
	assertEquals(ticketlessReg.status, 403);
	assertEquals(await ticketlessReg.json(), { error: 'EPAIRINGREQUIRED' });

	// Re-register device with the one-time ticket and re-pair with new authcode and new salt
	await registerTestDevice(testApp, token, 'auth-two', TEST_DEV, { pairingTicket: reauthData.ticket });
	await postSignedRpc(testApp, TEST_DEV, {
		op: 'sync_pull',
		token,
		authcode: 'auth-two',
		salt: 'c2FsdDI=',
		sinceSeq: 0,
	}).then((r) => r.json());

	const bootAfter = await testApp.handle(new Request(`http://example.com/${half}/bootstrap.json`)).then((r) =>
		r.json()
	);
	assertEquals(bootAfter.state, 'existing');
	assertEquals(bootAfter.salt, 'c2FsdDI=');
});

Deno.test('Batch 3 auth & proxy: trustProxy rightmost XFF, malformed hash safety, list authcode omission, monitor auth & ticket', async () => {
	// 1. Default trustProxy=false ignores spoofed X-Forwarded-For
	const directApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	for (let i = 0; i < 5; i++) {
		const res = await directApp.handle(
			new Request('http://example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
				body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'wrong' }),
			}),
		);
		assertEquals(res.status, 401);
	}
	const directBlocked = await directApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			headers: { 'x-forwarded-for': '203.0.113.99' },
			body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'wrong' }),
		}),
	);
	assertEquals(directBlocked.status, 429);

	// 2. trustProxy=true uses rightmost X-Forwarded-For entry (cannot bypass by prepending spoofed IPs)
	const proxyApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ trustProxy: true, adminHost: 'example.com' },
	);
	for (let i = 0; i < 5; i++) {
		const res = await proxyApp.handle(
			new Request('http://example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.50` },
				body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'wrong' }),
			}),
		);
		assertEquals(res.status, 401);
	}
	const proxyBlocked = await proxyApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			headers: { 'x-forwarded-for': '198.51.100.250, 203.0.113.50' },
			body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'wrong' }),
		}),
	);
	assertEquals(proxyBlocked.status, 429);

	// 3. Malformed admin hash length fails cleanly with 401 instead of throwing
	const badHashApp = new TiddlyPWASyncApp(new SQLiteDatastore(), 'dGVzdHNhbHQ=', 'AQID');
	const badHashRes = await badHashApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'test' }),
		}),
	);
	assertEquals(badHashRes.status, 401);

	// 4. op: 'list' does not leak authcode
	const listApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	const { token } = await listApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'create', atoken: 'test' }),
		}),
	).then((r) => r.json());
	await registerTestDevice(listApp, token, 'super-secret-authcode', TEST_DEV);
	await postSignedRpc(listApp, TEST_DEV, {
		op: 'sync_pull',
		token,
		authcode: 'super-secret-authcode',
		salt: 'c2FsdA==',
		sinceSeq: 0,
	}).then((r) => r.json());

	const listRes = await listApp.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'test' }),
		}),
	).then((r) => r.json());
	assertEquals(listRes.wikis.length, 1);
	assertEquals(listRes.wikis[0].authcode, undefined);
	assertEquals(listRes.wikis[0].hasAuthcode, true);
});

Deno.test('Batch 4 limits & streaming: pre-auth 413 body limit, payload bounds, and >40 tiddler keyset streaming', async () => {
	// 1. Pre-auth 413 body size ceiling (with and without Content-Length)
	const cappedApp = new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ maxBodyBytes: 512 },
	);
	const bigPayload = JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'x'.repeat(1024) });
	const clResp = await cappedApp.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			headers: { 'content-length': String(bigPayload.length) },
			body: bigPayload,
		}),
	);
	assertEquals(clResp.status, 413);
	assertEquals(await clResp.json(), { error: 'ETOOLARGE' });

	const streamBody = new ReadableStream<Uint8Array>({
		start(ctrl) {
			const bytes = new TextEncoder().encode(bigPayload);
			ctrl.enqueue(bytes.subarray(0, 300));
			ctrl.enqueue(bytes.subarray(300));
			ctrl.close();
		},
	});
	const streamResp = await cappedApp.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: streamBody,
		}),
	);
	assertEquals(streamResp.status, 413);
	assertEquals(await streamResp.json(), { error: 'ETOOLARGE' });

	// 2. Payload validation bounds (note, thash, iv, ackPatches, push_test)
	const tok = await createWiki();
	const longNote = await adminApi({ op: 'create', atoken: 'test', note: 'n'.repeat(1025) });
	assertEquals(longNote.error, 'EPROTO');

	const tooManyChanges = await api({
		op: 'sync_push',
		token: tok,
		authcode: 'test',
		changes: Array.from({ length: 251 }, () => ({ thash: 'AAAA' })),
	});
	assertEquals(tooManyChanges.error, 'EPROTO');

	const oversizedThash = await apiWithDev({
		op: 'sync_push',
		token: tok,
		authcode: 'test',
		changes: [{ thash: btoa('x'.repeat(65)), ct: 'AAAA' }],
	});
	assertEquals(oversizedThash.error, 'EPROTO');

	const oversizedIv = await apiWithDev({
		op: 'sync_push',
		token: tok,
		authcode: 'test',
		changes: [{ thash: 'AAAA', iv: btoa('x'.repeat(65)), ct: 'AAAA' }],
	});
	assertEquals(oversizedIv.error, 'EPROTO');

	const tooManyAck = await api({
		op: 'sync_pull',
		token: tok,
		authcode: 'test',
		sinceSeq: 0,
		ackPatches: Array.from({ length: 501 }, (_, i) => `p${i}`),
	});
	assertEquals(tooManyAck.error, 'EPROTO');

	const oversizedPush = await apiWithDev({
		op: 'push_test',
		token: tok,
		authcode: 'test',
		payload: { mode: 'encrypted', iv: 'AAAA', ct: 'a'.repeat(9000) },
	});
	assertEquals(oversizedPush.error, 'EPROTO');

	// 3. Multi-page bounded sync_pull (42 tiddlers across pages of 16)
	const batch = Array.from({ length: 42 }, (_, i) => ({
		thash: btoa(`tid_${String(i).padStart(3, '0')}`),
		iv: 'QUFBQUFBQUFBQUFB',
		ct: btoa(`body_${i}`),
		baseSeq: null,
	}));
	const writeRes = await syncPush(tok, 'test', batch);
	assertEquals(writeRes.committed?.length, 42);

	const collected: any[] = [];
	let cursorSeq = 0;
	let pages = 0;
	while (true) {
		const page = await syncPull(tok, 'test', cursorSeq, { limit: 16 });
		pages++;
		collected.push(...page.changes);
		cursorSeq = page.nextSeq;
		if (!page.hasMore) break;
	}
	assertEquals(pages, 3);
	assertEquals(collected.length, 42);
	assertEquals(new Set(collected.map((c: any) => c.thash)).size, 42);

	// 4. Targeted get_tiddlers fetches requested hashes with blobs
	const got = await apiWithDev({
		op: 'get_tiddlers',
		token: tok,
		authcode: 'test',
		thashes: [batch[0].thash, batch[41].thash],
	});
	assertEquals(got.tiddlers.length, 2);

	await deleteWiki(tok);
});

Deno.test('Batch 5 shutdown: app.shutdown closes active SSE /api/events streams cleanly', async () => {
	const db = new SQLiteDatastore();
	const sApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ sseHeartbeatMs: 50 },
	);
	const tok = 'wiki-sse-shutdown-1234567890123456';
	db.createWiki(tok);
	await registerTestDevice(sApp, tok, 'sse-auth', TEST_DEV);
	const { headers: sseDevHeaders } = await buildTestDeviceHeaders(TEST_DEV, {
		method: 'GET',
		pathname: '/api/events',
		op: 'sse',
	});

	const resp = await sApp.handle(
		new Request('http://example.com/api/events', {
			method: 'GET',
			headers: {
				'x-tiddlypwa-token': tok,
				'x-tiddlypwa-authcode': 'sse-auth',
				...sseDevHeaders,
			},
		}),
	);
	assertEquals(resp.status, 200);
	const reader = resp.body!.getReader();
	const first = await reader.read();
	assertEquals(first.done, false);

	sApp.shutdown();
	const closed = await reader.read();
	assertEquals(closed.done, true);
});

Deno.test('Batch 6 ops: healthz, strict basepath, x-accel-buffering, CORS, and error boundary', async () => {
	const db = new SQLiteDatastore();
	const customOrigin = 'https://app.example.com';
	const appWithBase = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'mywiki/',
		undefined,
		{ corsOrigin: customOrigin },
	);
	assertEquals(appWithBase.basepath, '/mywiki');

	// Requests outside normalized basepath must 404
	const rootResp = await appWithBase.handle(new Request('http://example.com/'));
	assertEquals(rootResp.status, 404);
	assertEquals(rootResp.headers.get('access-control-allow-origin'), customOrigin);
	const outApiResp = await appWithBase.handle(
		new Request('http://example.com/tid.dly', { method: 'POST', body: '{}' }),
	);
	assertEquals(outApiResp.status, 404);
	// Prefix trap /mywiki2 must also 404
	const prefixTrapResp = await appWithBase.handle(new Request('http://example.com/mywiki2/healthz'));
	assertEquals(prefixTrapResp.status, 404);

	// /mywiki/healthz returns 200 with no-store
	const healthOk = await appWithBase.handle(new Request('http://example.com/mywiki/healthz'));
	assertEquals(healthOk.status, 200);
	assertEquals(healthOk.headers.get('cache-control'), 'no-store');
	assertEquals(await healthOk.json(), { ok: true });

	// SSE /api/events includes x-accel-buffering: no and custom CORS origin
	const tok = 'wiki-b6-123456789012345678901234567890123456';
	db.createWiki(tok);
	await registerTestDevice(appWithBase, tok, 'b6-auth', TEST_DEV, { url: 'http://example.com/mywiki/tid.dly' });
	const { headers: b6SseHeaders } = await buildTestDeviceHeaders(TEST_DEV, {
		method: 'GET',
		pathname: '/mywiki/api/events',
		op: 'sse',
	});
	const sseResp = await appWithBase.handle(
		new Request('http://example.com/mywiki/api/events', {
			method: 'GET',
			headers: {
				'x-tiddlypwa-token': tok,
				'x-tiddlypwa-authcode': 'b6-auth',
				...b6SseHeaders,
			},
		}),
	);
	assertEquals(sseResp.status, 200);
	assertEquals(sseResp.headers.get('x-accel-buffering'), 'no');
	assertEquals(sseResp.headers.get('access-control-allow-origin'), customOrigin);
	await sseResp.body?.cancel();
	appWithBase.shutdown();

	// handleAppFile returns custom CORS header (both 200 and 304)
	await appWithBase.loadDefaultApp();
	const half = tok.slice(0, tok.length / 2);
	const appHtmlResp = await appWithBase.handle(new Request(`http://example.com/mywiki/${half}/app.html`));
	assertEquals(appHtmlResp.status, 200);
	assertEquals(appHtmlResp.headers.get('access-control-allow-origin'), customOrigin);
	const etag = appHtmlResp.headers.get('etag')!;
	await appHtmlResp.body?.cancel();
	const app304 = await appWithBase.handle(
		new Request(`http://example.com/mywiki/${half}/app.html`, { headers: { 'if-none-match': etag } }),
	);
	assertEquals(app304.status, 304);
	assertEquals(app304.headers.get('access-control-allow-origin'), customOrigin);

	// Error boundary: SQLITE_BUSY -> 503 EBUSY with CORS; generic error -> 500 EINTERNAL with CORS
	const origGetWiki = db.getWikiByPrefix.bind(db);
	db.getWikiByPrefix = () => {
		throw new Error('SQLITE_BUSY: database is locked');
	};
	const busyResp = await appWithBase.handle(new Request(`http://example.com/mywiki/${half}/app.html`));
	assertEquals(busyResp.status, 503);
	assertEquals(busyResp.headers.get('access-control-allow-origin'), customOrigin);
	assertEquals(await busyResp.json(), { error: 'EBUSY' });

	db.getWikiByPrefix = () => {
		throw new Error('unexpected crash');
	};
	const errResp = await appWithBase.handle(new Request(`http://example.com/mywiki/${half}/app.html`));
	assertEquals(errResp.status, 500);
	assertEquals(errResp.headers.get('access-control-allow-origin'), customOrigin);
	assertEquals(await errResp.json(), { error: 'EINTERNAL' });
	db.getWikiByPrefix = origGetWiki;

	// /healthz returns 503 when healthCheck() returns false
	db.close();
	const healthFail = await appWithBase.handle(new Request('http://example.com/mywiki/healthz'));
	assertEquals(healthFail.status, 503);
	assertEquals(await healthFail.json(), { ok: false });
});

Deno.test('Admin Console RPCs: note edit, wiki detail ZK redaction, device/share/watcher/push actions, server ops, and online backup', async () => {
	const db = new SQLiteDatastore();
	const adminApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);

	const rpc = (body: Record<string, unknown>) =>
		adminApp.handle(
			new Request('http://example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, atoken: 'test', ...body }),
			}),
		);

	try {
		// Create wiki and update its note
		const { token } = await (await rpc({ op: 'create', note: 'Initial Note' })).json();
		const updResp = await rpc({ op: 'admin_update_note', token, note: 'Renamed Ops Wiki' });
		assertEquals(updResp.status, 200);
		assertEquals(await updResp.json(), { ok: true, note: 'Renamed Ops Wiki' });

		// Seed device, push subscription, watcher + pending patch, and ZK share
		const now = Date.now();
		db.upsertWikiDevice({
			token,
			device_id: 'dev_admin_ops_01',
			public_key: 'test-pub-key',
			push_endpoint: 'https://push.example.org/secret-capability-token-xyz',
			created_at: now - 10_000,
			last_seen_at: now,
		});
		db.upsertPushSubscription({
			token,
			endpoint: 'https://push.example.org/secret-capability-token-xyz',
			p256dh: 'secret-p256dh',
			auth: 'secret-auth',
			ua_hint: 'Firefox Desktop',
			created_at: now,
		});
		db.upsertWatcherModule({
			token,
			watcher_id: 'watcher-daily-digest',
			code_hash: 'abc123',
			code_source: 'export default () => {};',
			allowed_hosts: 'api.example.org',
			schedule_cron: '0 9 * * *',
			timezone: 'UTC',
			watched_items: '[]',
			signature: 'sig',
		});
		db.updateWatcherRunState(token, 'watcher-daily-digest', '{}', now, 'Timeout fetching host');
		db.upsertPendingPatch({
			patch_id: 'patch-1',
			token,
			watcher_id: 'watcher-daily-digest',
			patch_json: '{}',
			created_at: now,
		});
		db.createShare({
			share_id: 'share_admin_ops_123456',
			token,
			iv: new Uint8Array(12),
			ct: new Uint8Array([1, 2, 3, 4]),
			created_at: now,
			expires_at: now + 3600_000,
			max_views: 5,
		});

		// Rich list includes enriched stats
		const listData = await (await rpc({ op: 'list' })).json();
		const wikiSummary = listData.wikis.find((w: { token: string }) => w.token === token);
		assertEquals(wikiSummary.note, 'Renamed Ops Wiki');
		assertEquals(wikiSummary.activeDeviceCount, 1);
		assertEquals(wikiSummary.watcherCount, 1);
		assertEquals(wikiSummary.watcherErrorCount, 1);
		assertEquals(wikiSummary.activeShareCount, 1);
		assertEquals(wikiSummary.pushSubCount, 1);

		// Wiki detail redacts push capability URL to hostname only
		const detailResp = await rpc({ op: 'admin_wiki_detail', token });
		assertEquals(detailResp.status, 200);
		const detail = await detailResp.json();
		assertEquals(detail.devices.length, 1);
		assertEquals(detail.shares.length, 1);
		assertEquals(detail.watchers.length, 1);
		assertEquals(detail.watchers[0].pendingPatchCount, 1);
		assertEquals(detail.pushSubscriptions.length, 1);
		assertEquals(detail.pushSubscriptions[0].endpointHost, 'push.example.org');
		assertEquals(JSON.stringify(detail).includes('secret-capability-token-xyz'), false);
		assertEquals(JSON.stringify(detail).includes('secret-p256dh'), false);

		// Revoke share, delete watcher, clear push, revoke device
		assertEquals(
			(await (await rpc({ op: 'admin_share_revoke', token, shareId: 'share_admin_ops_123456' })).json()).revoked,
			true,
		);
		const delWatch = await (await rpc({ op: 'admin_watcher_delete', token, watcherId: 'watcher-daily-digest' })).json();
		assertEquals(delWatch.ok, true);
		assertEquals(delWatch.removedPatches, 1);
		assertEquals((await (await rpc({ op: 'admin_push_clear', token })).json()).removed, 1);
		const revDev =
			await (await rpc({ op: 'admin_device_revoke', token, deviceId: 'dev_admin_ops_01', wipeRequested: true })).json();
		assertEquals(revDev.ok, true);
		assertEquals(revDev.wipeRequested, true);

		// Server status, verify, maintenance, GC
		const status = await (await rpc({ op: 'admin_server_status' })).json();
		assertEquals(typeof status.uptimeMs, 'number');
		assertEquals(status.db.schemaVersion, 15);

		const verify = await (await rpc({ op: 'admin_db_verify' })).json();
		assertEquals(verify.ok, true);
		assertEquals(verify.foreignKeyViolations.length, 0);

		const maint = await (await rpc({ op: 'admin_run_maintenance' })).json();
		assertEquals(maint.ok, true);

		const gcDry = await (await rpc({ op: 'admin_db_gc', dryRun: true })).json();
		assertEquals(gcDry.ok, true);
		assertEquals(gcDry.dryRun, true);
		assertEquals(gcDry.totalOrphanedChildRows, 0);

		// Online SQLite backup endpoint enforces auth and streams valid SQLite file with SHA-256
		const badBackup = await adminApp.handle(
			new Request('http://example.com/api/admin/backup', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ atoken: 'wrong' }),
			}),
		);
		assertEquals(badBackup.status, 401);

		const okBackup = await adminApp.handle(
			new Request('http://example.com/api/admin/backup', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ atoken: 'test' }),
			}),
		);
		assertEquals(okBackup.status, 200);
		assertEquals(okBackup.headers.get('content-type'), 'application/vnd.sqlite3');
		const shaHeader = okBackup.headers.get('x-backup-sha256') || '';
		assertEquals(shaHeader.length, 64);
		const buf = new Uint8Array(await okBackup.arrayBuffer());
		assertEquals(new TextDecoder().decode(buf.slice(0, 15)), 'SQLite format 3');
	} finally {
		adminApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 2 H2: pre-auth 256 KiB cap, op-scoped active-device limits, admin 1 MiB cap, and dbPath wiring', async () => {
	const db = new SQLiteDatastore(':memory:');
	const h2App = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	try {
		assertEquals(h2App.dbPath, ':memory:');
		assertEquals(PREAUTH_MAX_BODY_BYTES, 256 * 1024);

		const tok = 'wiki-h2-preauth-123456789012345678901234567';
		db.createWiki(tok);
		const dev = await createTestDeviceIdentity('dev_h2_active_01');
		assertEquals(db.hasActiveWikiDevice(dev.deviceId), false);
		await registerTestDevice(h2App, tok, 'h2-auth', dev);
		assertEquals(db.hasActiveWikiDevice(dev.deviceId), true);

		const bigPadding = 'x'.repeat(PREAUTH_MAX_BODY_BYTES + 1024);

		// Unauthenticated POST /tid.dly > 256 KiB -> 413 ETOOLARGE
		const unauthBig = await h2App.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'h2-auth', pad: bigPadding }),
			}),
		);
		assertEquals(unauthBig.status, 413);
		assertEquals((await unauthBig.json()).error, 'ETOOLARGE');

		// Authenticated small-op (sync_pull) > 256 KiB -> 413 ETOOLARGE
		const smallOpBig = await postSignedRpc(h2App, dev, {
			op: 'sync_pull',
			token: tok,
			authcode: 'h2-auth',
			sinceSeq: 0,
			pad: bigPadding,
		});
		assertEquals(smallOpBig.status, 413);
		assertEquals((await smallOpBig.json()).error, 'ETOOLARGE');

		// Authenticated active-device share_create > 256 KiB is allowed (up to 8 MiB)
		const bigCt = encodeBase64(new Uint8Array(210 * 1024).fill(7)); // ~280 KiB base64
		const shareBig = await postSignedRpc(h2App, dev, {
			op: 'share_create',
			token: tok,
			authcode: 'h2-auth',
			shareId: 'share_h2_big_test_01',
			iv: encodeBase64(new Uint8Array(12).fill(1)),
			ct: bigCt,
		});
		assertEquals(shareBig.status, 201);

		// Authenticated active-device sync_push > 256 KiB is allowed
		const pushBig = await postSignedRpc(h2App, dev, {
			op: 'sync_push',
			token: tok,
			authcode: 'h2-auth',
			changes: [{
				thash: encodeBase64(new Uint8Array(32).fill(9)),
				iv: encodeBase64(new Uint8Array(12).fill(2)),
				ct: bigCt,
				mtime: new Date().toISOString(),
				deleted: false,
			}],
		});
		assertEquals(pushBig.status, 200);

		// Revoked device proof with op=sync_push > 256 KiB -> rejected at pre-auth 256 KiB cap (413)
		db.revokeWikiDevice(tok, dev.deviceId, Date.now(), false);
		assertEquals(db.hasActiveWikiDevice(dev.deviceId), false);
		const revokedBig = await postSignedRpc(h2App, dev, {
			op: 'sync_push',
			token: tok,
			authcode: 'h2-auth',
			changes: [{
				thash: encodeBase64(new Uint8Array(32).fill(10)),
				iv: encodeBase64(new Uint8Array(12).fill(2)),
				ct: bigCt,
				mtime: new Date().toISOString(),
				deleted: false,
			}],
		});
		assertEquals(revokedBig.status, 413);
		assertEquals((await revokedBig.json()).error, 'ETOOLARGE');

		// Admin RPC > 1 MiB -> 413 ETOOLARGE
		const adminBig = await h2App.handle(
			new Request('http://example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: 'test', pad: 'a'.repeat(1024 * 1024 + 1024) }),
			}),
		);
		assertEquals(adminBig.status, 413);
		assertEquals((await adminBig.json()).error, 'ETOOLARGE');
	} finally {
		h2App.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 2 H8: strict CORS defaults, admin no-CORS, scoped custom-domain CORS, and unified security headers', async () => {
	const db = new SQLiteDatastore(':memory:');
	const sameOriginApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ trustProxy: true, allowUnrestrictedAdminProxy: true },
	);
	const wildcardApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ corsOrigin: '*', trustProxy: true, allowUnrestrictedAdminProxy: true },
	);
	const allowlistApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ corsOrigin: 'https://allowed.example.com', trustProxy: true, allowUnrestrictedAdminProxy: true },
	);
	try {
		await sameOriginApp.loadDefaultApp();
		assertEquals(sameOriginApp.corsMode, 'same-origin');
		assertEquals(wildcardApp.corsMode, 'wildcard');
		assertEquals(allowlistApp.corsMode, 'allowlist');

		const tok1 = 'wiki-h8-cors-1-1234567890123456789012345678';
		const tok2 = 'wiki-h8-cors-2-1234567890123456789012345678';
		const half1 = tok1.slice(0, Math.floor(tok1.length / 2));
		db.createWiki(tok1, 'W1', 'notes.example.com');
		db.createWiki(tok2, 'W2', 'work.example.com');

		// Default unset CORS_ORIGIN omits ACAO and sets CORP: same-origin
		const hzDefault = await sameOriginApp.handle(
			new Request('http://example.com/healthz', { headers: { origin: 'https://evil.example.com' } }),
		);
		assertEquals(hzDefault.headers.get('access-control-allow-origin'), null);
		assertEquals(hzDefault.headers.get('cross-origin-resource-policy'), 'same-origin');
		assertEquals(hzDefault.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(hzDefault.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(hzDefault.headers.get('strict-transport-security'), null);

		// Explicit CORS_ORIGIN=* emits ACAO: * and CORP: cross-origin on non-admin routes,
		// explicit allow-headers on preflight, and NEVER emits ACAO on admin routes
		const preflightApi = await wildcardApp.handle(new Request('http://example.com/tid.dly', { method: 'OPTIONS' }));
		assertEquals(preflightApi.status, 204);
		assertEquals(preflightApi.headers.get('access-control-allow-origin'), '*');
		assertEquals(preflightApi.headers.get('cross-origin-resource-policy'), 'cross-origin');
		const allowHeaders = preflightApi.headers.get('access-control-allow-headers') || '';
		assertEquals(allowHeaders.includes('*'), false);
		assert(allowHeaders.includes('x-tiddlypwa-device-proof'));
		assert(allowHeaders.includes('x-admin-token'));

		for (
			const req of [
				new Request('http://example.com/', { headers: { origin: 'https://evil.example.com' } }),
				new Request('http://example.com/admin/app.js', { headers: { origin: 'https://evil.example.com' } }),
				new Request('http://example.com/api/admin/rpc', {
					method: 'OPTIONS',
					headers: { origin: 'https://evil.example.com' },
				}),
				new Request('http://example.com/api/admin/rpc', {
					method: 'POST',
					headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'admin_passkey_status' }),
				}),
				new Request('http://example.com/api/admin/backup', {
					method: 'OPTIONS',
					headers: { origin: 'https://evil.example.com' },
				}),
				new Request('http://example.com/api/admin/templates', {
					method: 'OPTIONS',
					headers: { origin: 'https://evil.example.com' },
				}),
			]
		) {
			const res = await wildcardApp.handle(req);
			assertEquals(res.headers.get('access-control-allow-origin'), null, `Admin route must not emit ACAO: ${req.url}`);
			assertEquals(res.headers.get('cross-origin-resource-policy'), 'same-origin');
			await res.body?.cancel();
		}

		// Custom-domain auto-allow in allowlist mode must NOT allow querying other wikis or /healthz (no oracle)
		const hzProbe = await allowlistApp.handle(
			new Request('http://admin.example.com/healthz', { headers: { origin: 'https://notes.example.com' } }),
		);
		assertEquals(hzProbe.headers.get('access-control-allow-origin'), null);

		const crossWikiProbe = await allowlistApp.handle(
			new Request('http://work.example.com/bootstrap.json', { headers: { origin: 'https://notes.example.com' } }),
		);
		assertEquals(crossWikiProbe.headers.get('access-control-allow-origin'), null);

		const sameDomainOk = await allowlistApp.handle(
			new Request('http://notes.example.com/bootstrap.json', { headers: { origin: 'https://notes.example.com' } }),
		);
		assertEquals(sameDomainOk.headers.get('access-control-allow-origin'), 'https://notes.example.com');
		assertEquals(sameDomainOk.headers.get('cross-origin-resource-policy'), 'cross-origin');

		// HTTPS triggers HSTS + upgrade-insecure-requests on app.html, HTTP omits both
		const httpsAppHtml = await sameOriginApp.handle(
			new Request(`http://example.com/${half1}/app.html`, {
				headers: { 'x-forwarded-proto': 'https' },
			}),
		);
		assertEquals(httpsAppHtml.status, 200);
		assertEquals(httpsAppHtml.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
		assert((httpsAppHtml.headers.get('content-security-policy') || '').includes('upgrade-insecure-requests'));
		await httpsAppHtml.body?.cancel();

		const httpAppHtml = await sameOriginApp.handle(
			new Request(`http://localhost/${half1}/app.html`),
		);
		assertEquals(httpAppHtml.status, 200);
		assertEquals(httpAppHtml.headers.get('strict-transport-security'), null);
		assertEquals(
			(httpAppHtml.headers.get('content-security-policy') || '').includes('upgrade-insecure-requests'),
			false,
		);
		await httpAppHtml.body?.cancel();
	} finally {
		sameOriginApp.shutdown();
		wildcardApp.shutdown();
		allowlistApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 2 M2: unauth rate limits for wiki auth failures, halftoken misses, and SSE auth failures', async () => {
	const db = new SQLiteDatastore(':memory:');
	const rlApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	try {
		const tok = 'wiki-m2-ratelimit-1234567890123456789012345';
		db.createWiki(tok);
		db.updateWikiAuthcode(tok, 'real-authcode');

		// 1. Wiki auth failures (verify_auth / device_register): 30 allowed -> 31st returns 429 ERATELIMIT
		for (let i = 0; i < 30; i++) {
			const res = await rlApp.handle(
				new Request('http://example.com/tid.dly', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'wrong' }),
				}),
			);
			assertEquals(res.status, 401);
		}
		const blockedWikiAuth = await rlApp.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'wrong' }),
			}),
		);
		assertEquals(blockedWikiAuth.status, 429);
		assertEquals((await blockedWikiAuth.json()).error, 'ERATELIMIT');
		assert(Number(blockedWikiAuth.headers.get('retry-after')) >= 1);

		// 2. Halftoken misses: 60 allowed -> 61st returns 429 ERATELIMIT
		for (let i = 0; i < 60; i++) {
			const res = await rlApp.handle(
				new Request(`http://example.com/nonexistent_halftoken_${String(i).padStart(4, '0')}/`),
			);
			assertEquals(res.status, 404);
		}
		const blockedHalf = await rlApp.handle(new Request('http://example.com/nonexistent_halftoken_9999/app.html'));
		assertEquals(blockedHalf.status, 429);
		assertEquals((await blockedHalf.json()).error, 'ERATELIMIT');
		assert(Number(blockedHalf.headers.get('retry-after')) >= 1);

		// 3. SSE auth failures: 30 allowed -> 31st returns 429 ERATELIMIT
		for (let i = 0; i < 30; i++) {
			const res = await rlApp.handle(
				new Request('http://example.com/api/events', {
					headers: { 'x-tiddlypwa-token': tok, 'x-tiddlypwa-authcode': 'wrong' },
				}),
			);
			assertEquals(res.status, 401);
		}
		const blockedSse = await rlApp.handle(
			new Request('http://example.com/api/events', {
				headers: { 'x-tiddlypwa-token': tok, 'x-tiddlypwa-authcode': 'wrong' },
			}),
		);
		assertEquals(blockedSse.status, 429);
		assertEquals((await blockedSse.json()).error, 'ERATELIMIT');
		assert(Number(blockedSse.headers.get('retry-after')) >= 1);
	} finally {
		rlApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H2: pre-auth 256 KiB cap blocks unauth and forged-proof POST /tid.dly while signed active sync_push succeeds', async () => {
	const db = new SQLiteDatastore(':memory:');
	const h2App = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	try {
		const tok = 'wiki-p3-h2-preauth-12345678901234567890123';
		db.createWiki(tok);
		const activeDev = await createTestDeviceIdentity('dev_p3_h2_active_01');
		const forgedDev = await createTestDeviceIdentity('dev_p3_h2_forged_99');
		await registerTestDevice(h2App, tok, 'p3-h2-auth', activeDev);

		const bigCt = encodeBase64(new Uint8Array(210 * 1024).fill(5)); // ~280 KiB base64 (> 256 KiB)
		const pushPayload = {
			tiddlypwa: 1,
			op: 'sync_push',
			token: tok,
			authcode: 'p3-h2-auth',
			changes: [{
				thash: encodeBase64(new Uint8Array(32).fill(3)),
				iv: encodeBase64(new Uint8Array(12).fill(4)),
				ct: bigCt,
				mtime: new Date().toISOString(),
				deleted: false,
			}],
		};
		const pushBodyStr = JSON.stringify(pushPayload);
		assert(pushBodyStr.length > PREAUTH_MAX_BODY_BYTES);

		// 1. Unauthenticated POST > 256 KiB -> 413 ETOOLARGE
		const unauthResp = await h2App.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: pushBodyStr,
			}),
		);
		assertEquals(unauthResp.status, 413);
		assertEquals((await unauthResp.json()).error, 'ETOOLARGE');

		// 2. Forged/unregistered device proof claiming op=sync_push > 256 KiB -> 413 ETOOLARGE
		const { headers: forgedHeaders } = await buildTestDeviceHeaders(forgedDev, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'sync_push',
			bodyStr: pushBodyStr,
		});
		const forgedResp = await h2App.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...forgedHeaders },
				body: pushBodyStr,
			}),
		);
		assertEquals(forgedResp.status, 413);
		assertEquals((await forgedResp.json()).error, 'ETOOLARGE');

		// 3. Malformed garbage proof header > 256 KiB -> 413 ETOOLARGE
		const garbageProofResp = await h2App.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-tiddlypwa-device-proof': 'not-a-valid-proof.header',
				},
				body: pushBodyStr,
			}),
		);
		assertEquals(garbageProofResp.status, 413);
		assertEquals((await garbageProofResp.json()).error, 'ETOOLARGE');

		// 4. Validly signed active-device sync_push > 256 KiB -> 200
		const validResp = await postSignedRpc(h2App, activeDev, {
			op: 'sync_push',
			token: tok,
			authcode: 'p3-h2-auth',
			changes: pushPayload.changes,
		});
		assertEquals(validResp.status, 200);
		const validJson = await validResp.json();
		assertEquals(validJson.committed.length, 1);
	} finally {
		h2App.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H2: chunked POST /api/admin/templates rejects unauth streams before reading chunks and caps oversized streams', async () => {
	const db = new SQLiteDatastore(':memory:');
	const tplApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ maxBodyBytes: 32 * 1024 },
	);
	try {
		// 1. Missing X-Admin-Token with chunked ReadableStream (no Content-Length) -> 401 BEFORE pulling any chunk
		let unauthPulls = 0;
		let unauthCancelled = false;
		const unauthStream = new ReadableStream<Uint8Array>(
			{
				pull(ctrl) {
					unauthPulls++;
					ctrl.enqueue(new Uint8Array(4096).fill(65));
					ctrl.close();
				},
				cancel() {
					unauthCancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const unauthResp = await tplApp.handle(
			new Request('http://example.com/api/admin/templates', {
				method: 'POST',
				headers: { 'content-type': 'multipart/form-data; boundary=----tiddlypwa' },
				body: unauthStream,
			}),
		);
		assertEquals(unauthResp.status, 401);
		assertEquals((await unauthResp.json()).error, 'EAUTH');
		assertEquals(unauthPulls, 0);
		assertEquals(unauthCancelled, true);

		// 2. Wrong X-Admin-Token with chunked ReadableStream (no Content-Length) -> 401 BEFORE pulling any chunk
		let wrongAuthPulls = 0;
		let wrongAuthCancelled = false;
		const wrongAuthStream = new ReadableStream<Uint8Array>(
			{
				pull(ctrl) {
					wrongAuthPulls++;
					ctrl.enqueue(new Uint8Array(4096).fill(66));
					ctrl.close();
				},
				cancel() {
					wrongAuthCancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const wrongAuthResp = await tplApp.handle(
			new Request('http://example.com/api/admin/templates', {
				method: 'POST',
				headers: {
					'content-type': 'multipart/form-data; boundary=----tiddlypwa',
					'x-admin-token': 'wrong-admin-token',
				},
				body: wrongAuthStream,
			}),
		);
		assertEquals(wrongAuthResp.status, 401);
		assertEquals((await wrongAuthResp.json()).error, 'EAUTH');
		assertEquals(wrongAuthPulls, 0);
		assertEquals(wrongAuthCancelled, true);

		// 3. Authenticated oversized chunked ReadableStream (no Content-Length) -> 413 ETEMPLATETOOLARGE
		let chunksSent = 0;
		const oversizedStream = new ReadableStream<Uint8Array>({
			pull(ctrl) {
				if (chunksSent >= 12) {
					ctrl.close();
					return;
				}
				chunksSent++;
				ctrl.enqueue(new Uint8Array(8 * 1024).fill(67)); // 96 KiB > 32 KiB cap
			},
		});
		const oversizedResp = await tplApp.handle(
			new Request('http://example.com/api/admin/templates', {
				method: 'POST',
				headers: {
					'content-type': 'multipart/form-data; boundary=----tiddlypwa',
					'x-admin-token': 'test',
				},
				body: oversizedStream,
			}),
		);
		assertEquals(oversizedResp.status, 413);
		assertEquals((await oversizedResp.json()).error, 'ETEMPLATETOOLARGE');
		assert(chunksSent < 12, 'Stream should be aborted once size cap is exceeded');
	} finally {
		tplApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H3: non-br GET /:halftoken/app.html caches and reuses defaultAppFiles rawBody Uint8Array', async () => {
	const db = new SQLiteDatastore(':memory:');
	const cacheApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	try {
		await cacheApp.loadDefaultApp();
		assertEquals(cacheApp.defaultAppFiles.get('app.html')?.rawBody, undefined);

		const tok = 'wiki-p3-h3-cached-raw-12345678901234567890';
		db.createWiki(tok);
		const halftoken = tok.slice(0, Math.floor(tok.length / 2));

		const resp1 = await cacheApp.handle(
			new Request(`http://example.com/${halftoken}/app.html`, {
				headers: { 'accept-encoding': 'gzip, deflate' },
			}),
		);
		assertEquals(resp1.status, 200);
		assertEquals(resp1.headers.get('content-encoding'), null);
		const bytes1 = new Uint8Array(await resp1.arrayBuffer());
		const cachedRef1 = cacheApp.defaultAppFiles.get('app.html')?.rawBody;
		assert(cachedRef1 instanceof Uint8Array);
		assertEquals(cachedRef1.byteLength, bytes1.byteLength);

		const resp2 = await cacheApp.handle(
			new Request(`http://example.com/${halftoken}/app.html`, {
				headers: { 'accept-encoding': 'identity' },
			}),
		);
		assertEquals(resp2.status, 200);
		assertEquals(resp2.headers.get('content-encoding'), null);
		const bytes2 = new Uint8Array(await resp2.arrayBuffer());
		const cachedRef2 = cacheApp.defaultAppFiles.get('app.html')?.rawBody;
		assert(cachedRef1 === cachedRef2, 'Expected second non-br call to reuse exact cached Uint8Array reference');
		assertEquals(bytes2, bytes1);
	} finally {
		cacheApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H1: 4,097-IP eviction resistance keeps blocked victim IP blocked across PairingIpRateLimiter, IpWindowRateLimiter, and AdminAuthGuard', () => {
	const victimIp = '198.51.100.42';
	const nowMs = 1_700_000_000_000;
	const makeFloodIp = (i: number) => `10.${(i >> 8) & 255}.${i & 255}.1`;

	// 1. PairingIpRateLimiter (default maxKeys = 4096, maxReqs = 25)
	const pairingLimiter = new PairingIpRateLimiter();
	for (let i = 0; i < 25; i++) {
		assertEquals(pairingLimiter.allow(victimIp, nowMs), true);
	}
	assertEquals(pairingLimiter.allow(victimIp, nowMs), false);
	for (let i = 1; i <= 4100; i++) {
		pairingLimiter.allow(makeFloodIp(i), nowMs);
	}
	assertEquals(
		pairingLimiter.allow(victimIp, nowMs),
		false,
		'PairingIpRateLimiter must keep blocked victim IP blocked after 4,100 distinct IPs',
	);

	// 2. IpWindowRateLimiter (default maxKeys = 4096)
	const windowLimiter = new IpWindowRateLimiter(5, 60_000, 4096);
	for (let i = 0; i < 5; i++) {
		windowLimiter.record(victimIp, nowMs);
	}
	assertEquals(windowLimiter.isLimited(victimIp, nowMs).limited, true);
	for (let i = 1; i <= 4100; i++) {
		windowLimiter.record(makeFloodIp(i), nowMs);
	}
	assertEquals(
		windowLimiter.isLimited(victimIp, nowMs).limited,
		true,
		'IpWindowRateLimiter must keep blocked victim IP blocked after 4,100 distinct IPs',
	);
	assertEquals(windowLimiter.check(victimIp, nowMs).allowed, false);

	// 3. AdminAuthGuard (ADMIN_FAILURES_MAX_KEYS = 4096)
	const guard = new AdminAuthGuard();
	const mockCtx = { corsHeaders: () => ({}) } as unknown as ServerContext;
	for (let i = 0; i < 5; i++) {
		guard.recordAttempt(victimIp, true);
	}
	assertEquals(guard.checkRateLimit(mockCtx, victimIp)?.status, 429);
	for (let i = 1; i <= 4100; i++) {
		guard.recordAttempt(makeFloodIp(i), true);
	}
	assertEquals(guard.checkRateLimit(mockCtx, victimIp)?.status, 429);

	// Also verify AdminAuthGuard passkey options limiter resists 4,100-IP flood
	for (let i = 0; i < 15; i++) {
		assertEquals(guard.checkPasskeyOptionsRateLimit(mockCtx, victimIp), null);
	}
	assertEquals(guard.checkPasskeyOptionsRateLimit(mockCtx, victimIp)?.status, 429);
	for (let i = 1; i <= 4100; i++) {
		guard.checkPasskeyOptionsRateLimit(mockCtx, makeFloodIp(i));
	}
	assertEquals(
		guard.checkPasskeyOptionsRateLimit(mockCtx, victimIp)?.status,
		429,
		'AdminAuthGuard passkey options limiter must keep blocked victim IP blocked after 4,100 distinct IPs',
	);
});

Deno.test('Phase 3 M2: repeated verify_auth 401s, bootstrap.json 404 misses, and /api/events 401s return 429 ERATELIMIT with retry-after', async () => {
	const db = new SQLiteDatastore(':memory:');
	const rlApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		undefined,
		{ trustProxy: true, allowUnrestrictedAdminProxy: true },
	);
	try {
		const tok = 'wiki-p3-m2-ratelimit-123456789012345678901';
		db.createWiki(tok);
		db.updateWikiAuthcode(tok, 'secret-authcode');

		// 1. verify_auth 401s -> 429 ERATELIMIT on 31st attempt
		for (let i = 0; i < 30; i++) {
			const res = await rlApp.handle(
				new Request('http://example.com/tid.dly', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'bad' }),
				}),
			);
			assertEquals(res.status, 401);
		}
		const verify429 = await rlApp.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tok, authcode: 'bad' }),
			}),
		);
		assertEquals(verify429.status, 429);
		assertEquals((await verify429.json()).error, 'ERATELIMIT');
		assert(Number(verify429.headers.get('retry-after')) >= 1);

		// 2. /:halftoken/bootstrap.json 404 misses -> 429 ERATELIMIT on 61st attempt
		for (let i = 0; i < 60; i++) {
			const res = await rlApp.handle(
				new Request(`http://example.com/missing_boot_half_${String(i).padStart(4, '0')}/bootstrap.json`, {
					headers: { 'x-forwarded-for': '198.51.100.12' },
				}),
			);
			assertEquals(res.status, 404);
		}
		const boot429 = await rlApp.handle(
			new Request('http://example.com/missing_boot_half_9999/bootstrap.json', {
				headers: { 'x-forwarded-for': '198.51.100.12' },
			}),
		);
		assertEquals(boot429.status, 429);
		assertEquals((await boot429.json()).error, 'ERATELIMIT');
		assert(Number(boot429.headers.get('retry-after')) >= 1);

		// 3. /api/events 401s -> 429 ERATELIMIT on 31st attempt
		for (let i = 0; i < 30; i++) {
			const res = await rlApp.handle(
				new Request('http://example.com/api/events', {
					headers: {
						'x-tiddlypwa-token': tok,
						'x-tiddlypwa-authcode': 'wrong',
						'x-forwarded-for': '198.51.100.13',
					},
				}),
			);
			assertEquals(res.status, 401);
		}
		const events429 = await rlApp.handle(
			new Request('http://example.com/api/events', {
				headers: {
					'x-tiddlypwa-token': tok,
					'x-tiddlypwa-authcode': 'wrong',
					'x-forwarded-for': '198.51.100.13',
				},
			}),
		);
		assertEquals(events429.status, 429);
		assertEquals((await events429.json()).error, 'ERATELIMIT');
		assert(Number(events429.headers.get('retry-after')) >= 1);
	} finally {
		rlApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('L1: app.checkDeviceAuth fails closed with 400 EPROTO when request proof metadata is missing', async () => {
	const db = new SQLiteDatastore(':memory:');
	const localApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	try {
		const token = 'wiki-l1-proof-meta-missing-123456789012345';
		const authcode = 'l1-proof-meta-auth';
		db.createWiki(token);
		const dev = await registerTestDevice(localApp, token, authcode);
		const wiki = db.getWiki(token)!;

		const bodyStr = JSON.stringify({ tiddlypwa: 1, op: 'sync_pull', token, authcode, sinceSeq: 0 });
		const { headers: rawHeaders } = await buildTestDeviceHeaders(dev, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'sync_pull',
			bodyStr,
		});

		// Without attachRequestProofMeta(headers, ...), checkDeviceAuth MUST fail closed with 400 EPROTO
		const headersWithoutMeta = new Headers(rawHeaders);
		const missingMetaRes = await localApp.checkDeviceAuth(wiki, { op: 'sync_pull' }, headersWithoutMeta);
		assertEquals(missingMetaRes.ok, false);
		if (!missingMetaRes.ok) {
			assertEquals(missingMetaRes.response.status, 400);
			assertEquals(await missingMetaRes.response.json(), { error: 'EPROTO' });
		}

		// Once request proof metadata is attached, the exact same headers verify cleanly
		attachRequestProofMeta(headersWithoutMeta, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'sync_pull',
			bodyHash: computeBodySha256B64Url(bodyStr),
		});
		const validRes = await localApp.checkDeviceAuth(wiki, { op: 'sync_pull' }, headersWithoutMeta);
		assertEquals(validRes.ok, true);
		if (validRes.ok) {
			assertEquals(validRes.deviceId, dev.deviceId);
		}
	} finally {
		localApp.shutdown();
		db.checkpointAndClose();
	}
});

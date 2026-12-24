import { assertEquals } from '@std/assert';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { postSignedRpc, registerTestDevice } from './test_device_helper.ts';

const app = new TiddlyPWASyncApp(
	new SQLiteDatastore(),
	'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
	'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
);

const adminApi = (data: Record<string, unknown>) =>
	app.handle(
		new Request('http://example.com/api/admin/rpc', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		}),
	);

const createWikiWithDevice = async (authcode = 'test') => {
	const createRes = await adminApi({ op: 'create', atoken: 'test' });
	const { token } = await createRes.json();
	const dev = await registerTestDevice(app, token as string, authcode);
	return { token: token as string, dev };
};

Deno.test('sync_pull returns headSeq 0 for empty database', async () => {
	const { token, dev } = await createWikiWithDevice();

	const syncResp = await postSignedRpc(app, dev, {
		op: 'sync_pull',
		token,
		authcode: 'test',
		sinceSeq: 0,
	});
	assertEquals(syncResp.status, 200);
	const json = await syncResp.json();
	assertEquals(json.headSeq, 0);
	assertEquals(json.nextSeq, 0);
	assertEquals(json.hasMore, false);
	assertEquals(json.changes.length, 0);

	await adminApi({ op: 'delete', atoken: 'test', token });
});

Deno.test('sync_push assigns monotonic serverSeq and sync_pull advances nextSeq', async () => {
	const { token, dev } = await createWikiWithDevice();

	// 1. Write a tiddler
	const writeResp = await postSignedRpc(app, dev, {
		op: 'sync_push',
		token,
		authcode: 'test',
		changes: [
			{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: '1111', baseSeq: null },
		],
	});
	assertEquals(writeResp.status, 200);
	const writeJson = await writeResp.json();
	assertEquals(writeJson.committed.length, 1);
	assertEquals(writeJson.committed[0].serverSeq, 1);
	assertEquals(writeJson.headSeq, 1);

	// 2. Read the tiddler via sync_pull
	const readResp = await postSignedRpc(app, dev, {
		op: 'sync_pull',
		token,
		authcode: 'test',
		sinceSeq: 0,
	});
	const readJson = await readResp.json();
	assertEquals(readJson.headSeq, 1);
	assertEquals(readJson.nextSeq, 1);
	assertEquals(readJson.changes.length, 1);
	assertEquals(readJson.changes[0].serverSeq, 1);

	await adminApi({ op: 'delete', atoken: 'test', token });
});

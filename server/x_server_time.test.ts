import { assertEquals } from '@std/assert';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';

const app = new TiddlyPWASyncApp(
	new SQLiteDatastore(),
	'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
	'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
);

const DEVICE_ID = 'dev_x_server_time_01';
const DEVICE_SECRET = 'secret-x-server-time-0001';

const api = (data: Record<string, unknown>) =>
	app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		}),
	);

const createWikiWithDevice = async (authcode = 'test') => {
	const createRes = await api({ op: 'create', atoken: 'test' });
	const { token } = await createRes.json();
	await api({ op: 'device_register', token, authcode, deviceId: DEVICE_ID, deviceSecret: DEVICE_SECRET });
	return token as string;
};

Deno.test('sync_pull returns headSeq 0 for empty database', async () => {
	const token = await createWikiWithDevice();

	const syncResp = await api({
		op: 'sync_pull',
		token,
		authcode: 'test',
		deviceId: DEVICE_ID,
		deviceSecret: DEVICE_SECRET,
		sinceSeq: 0,
	});
	assertEquals(syncResp.status, 200);
	const json = await syncResp.json();
	assertEquals(json.headSeq, 0);
	assertEquals(json.nextSeq, 0);
	assertEquals(json.hasMore, false);
	assertEquals(json.changes.length, 0);

	await api({ op: 'delete', atoken: 'test', token });
});

Deno.test('sync_push assigns monotonic serverSeq and sync_pull advances nextSeq', async () => {
	const token = await createWikiWithDevice();

	// 1. Write a tiddler
	const writeResp = await api({
		op: 'sync_push',
		token,
		authcode: 'test',
		deviceId: DEVICE_ID,
		deviceSecret: DEVICE_SECRET,
		changes: [
			{ thash: 'T3dP', ct: '1111', baseSeq: null },
		],
	});
	assertEquals(writeResp.status, 200);
	const writeJson = await writeResp.json();
	assertEquals(writeJson.committed.length, 1);
	assertEquals(writeJson.committed[0].serverSeq, 1);
	assertEquals(writeJson.headSeq, 1);

	// 2. Read the tiddler via sync_pull
	const readResp = await api({
		op: 'sync_pull',
		token,
		authcode: 'test',
		deviceId: DEVICE_ID,
		deviceSecret: DEVICE_SECRET,
		sinceSeq: 0,
	});
	const readJson = await readResp.json();
	assertEquals(readJson.headSeq, 1);
	assertEquals(readJson.nextSeq, 1);
	assertEquals(readJson.changes.length, 1);
	assertEquals(readJson.changes[0].serverSeq, 1);

	await api({ op: 'delete', atoken: 'test', token });
});

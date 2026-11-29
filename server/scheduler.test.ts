import { assertEquals } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { decryptWebPushPayload, getOrCreateVapidKeys } from './webpush.ts';
import { tickScheduledNotifications } from './scheduler.ts';

async function generateMockBrowserSubscription() {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		true,
		['deriveBits'],
	);
	const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
	const authBytes = crypto.getRandomValues(new Uint8Array(16));
	return {
		keyPair,
		pubRaw,
		authBytes,
		p256dh: encodeBase64Url(pubRaw),
		auth: encodeBase64Url(authBytes),
	};
}

Deno.test('sync_schedules and tickScheduledNotifications: E2E encrypted broadcast and device-scoped delivery', async () => {
	const db = new SQLiteDatastore(':memory:');
	const sentDeliveries: Array<{ url: string; body: Uint8Array }> = [];
	const mockFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(init?.body as ArrayBuffer);
		sentDeliveries.push({ url, body });
		return Promise.resolve(new Response(null, { status: 201 }));
	}) as typeof fetch;

	const salt = 'dGVzdHNhbHQ=';
	const hash = 'b40b7fb8ff5be8f6bb91f2a7fecce7be0be3de583ba80d98fe9f4d708ef6d39f';
	const app = new TiddlyPWASyncApp(db, salt, hash, '', 'mailto:test@example.com');
	app.pushFetchFn = mockFetch;

	const token = 'wiki_sched_token_12345678901234567890';
	db.createWiki(token, 'Schedule Wiki');
	db.updateWikiAuthcode(token, 'valid_auth');
	const deviceId = 'dev_sched_test_01';
	const deviceSecret = 'secret-sched-test-0001';
	await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'device_register',
				token,
				authcode: 'valid_auth',
				deviceId,
				deviceSecret,
			}),
		}),
	);

	const subA = await generateMockBrowserSubscription();
	const subB = await generateMockBrowserSubscription();
	const endpointA = 'https://push.example.net/send/dev-a';
	const endpointB = 'https://push.example.net/send/dev-b';

	db.upsertPushSubscription({
		token,
		endpoint: endpointA,
		p256dh: subA.p256dh,
		auth: subA.auth,
		ua_hint: 'Device A',
		created_at: 1000,
	});
	db.upsertPushSubscription({
		token,
		endpoint: endpointB,
		p256dh: subB.p256dh,
		auth: subB.auth,
		ua_hint: 'Device B',
		created_at: 1001,
	});

	// Simulate client-side this.pushKey encryption
	const pushKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	const iv1 = crypto.getRandomValues(new Uint8Array(12));
	const plain1 = new TextEncoder().encode(JSON.stringify({
		title: 'Manga Vol. 12 Release',
		body: 'Releases today!',
		tag: 'rule-manga-12',
		data: { navigateTo: 'Manga Vol. 12' },
	}));
	const ct1 = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv1 }, pushKey, plain1));

	const iv2 = crypto.getRandomValues(new Uint8Array(12));
	const plain2 = new TextEncoder().encode(JSON.stringify({
		title: 'Pomodoro Timer Done',
		body: '25m focus session finished',
		tag: 'adhoc-pomodoro',
	}));
	const ct2 = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv2 }, pushKey, plain2));

	// Call op: 'sync_schedules' via app.handle
	const syncResp = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync_schedules',
				token,
				authcode: 'valid_auth',
				deviceId,
				deviceSecret,
				upserts: [
					{
						// Tier 2 rule notification: due at t=5000, broadcast to all devices
						scheduleId: 'sched_rule_1',
						triggerAt: 5000,
						payload: { mode: 'encrypted', iv: encodeBase64(iv1), ct: encodeBase64(ct1) },
						targetEndpoint: null,
					},
					{
						// Tier 3 ad-hoc timer: due at t=5500, scoped only to Device A
						scheduleId: 'sched_timer_devA',
						triggerAt: 5500,
						payload: { mode: 'encrypted', iv: encodeBase64(iv2), ct: encodeBase64(ct2) },
						targetEndpoint: endpointA,
					},
					{
						// Future schedule due at t=9000
						scheduleId: 'sched_future',
						triggerAt: 9000,
						payload: { mode: 'encrypted', iv: encodeBase64(iv1), ct: encodeBase64(ct1) },
						targetEndpoint: null,
					},
				],
			}),
		}),
	);
	assertEquals(syncResp.status, 200);
	const syncJson = await syncResp.json();
	assertEquals(syncJson, { ok: true, upserted: 3, removed: 0 });

	// Tick at nowMs = 6000 -> should process sched_rule_1 (2 deliveries: A + B) and sched_timer_devA (1 delivery: A)
	const vapid = await getOrCreateVapidKeys(db);
	const tickRes = await tickScheduledNotifications(db, vapid, {
		nowMs: 6000,
		subject: 'mailto:test@example.com',
		fetchFn: mockFetch,
	});
	assertEquals(tickRes, { processed: 2, sent: 3, failed: 0, pruned: 0 });
	assertEquals(sentDeliveries.length, 3);

	// Verify RFC 8291 outer decryption + client AES-GCM inner decryption on Device A's first delivery
	const devADelivery = sentDeliveries.find((d) => d.url === endpointA)!;
	const outerDecrypted = await decryptWebPushPayload(
		devADelivery.body,
		subA.keyPair.privateKey,
		subA.pubRaw,
		subA.authBytes,
	);
	const envelope = JSON.parse(outerDecrypted);
	assertEquals(envelope.mode, 'encrypted');
	const innerBytes = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: Uint8Array.from(atob(envelope.iv), (c) => c.charCodeAt(0)) },
		pushKey,
		Uint8Array.from(atob(envelope.ct), (c) => c.charCodeAt(0)),
	);
	const innerNotif = JSON.parse(new TextDecoder().decode(innerBytes));
	assertEquals(innerNotif.title, 'Manga Vol. 12 Release');
	assertEquals(innerNotif.data.navigateTo, 'Manga Vol. 12');

	// Verify only sched_future remains in DB
	const remaining = db.listScheduledNotifications(token);
	assertEquals(remaining.length, 1);
	assertEquals(remaining[0].schedule_id, 'sched_future');

	// Cancel sched_future via op: 'sync_schedules' removals
	const cancelResp = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync_schedules',
				token,
				authcode: 'valid_auth',
				deviceId,
				deviceSecret,
				removals: ['sched_future'],
			}),
		}),
	);
	assertEquals(cancelResp.status, 200);
	assertEquals(await cancelResp.json(), { ok: true, upserted: 0, removed: 1 });
	assertEquals(db.listScheduledNotifications(token).length, 0);
});

Deno.test('sync_schedules: rejects wrong authcode or malformed payloads', async () => {
	const db = new SQLiteDatastore(':memory:');
	const salt = 'dGVzdHNhbHQ=';
	const hash = 'b40b7fb8ff5be8f6bb91f2a7fecce7be0be3de583ba80d98fe9f4d708ef6d39f';
	const app = new TiddlyPWASyncApp(db, salt, hash);

	const token = 'wiki_sched_err_12345678901234567890';
	db.createWiki(token, 'Schedule Error Wiki');
	db.updateWikiAuthcode(token, 'correct_auth');
	const deviceId = 'dev_sched_err_01';
	const deviceSecret = 'secret-sched-err-0001';
	await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'device_register',
				token,
				authcode: 'correct_auth',
				deviceId,
				deviceSecret,
			}),
		}),
	);

	// Wrong authcode
	const badAuth = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync_schedules',
				token,
				authcode: 'wrong_auth',
				deviceId,
				deviceSecret,
				upserts: [],
			}),
		}),
	);
	assertEquals(badAuth.status, 401);

	// Invalid payload mode
	const badMode = await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync_schedules',
				token,
				authcode: 'correct_auth',
				deviceId,
				deviceSecret,
				upserts: [{
					scheduleId: 's1',
					triggerAt: 5000,
					payload: { mode: 'unknown' },
				}],
			}),
		}),
	);
	assertEquals(badMode.status, 400);
});

Deno.test('Tier 2 date parsing: date-only local time + default-time vs full timestamps + offset-minutes', () => {
	// Replicate PWAStorage.prototype.parseRuleTriggerAt logic
	function parseRuleTriggerAt(rawVal: unknown, defaultTimeStr = '09:00', offsetMinutes = 0): number | null {
		if (rawVal === undefined || rawVal === null) return null;
		const str = String(rawVal).trim();
		if (!str) return null;

		let hours = 9;
		let minutes = 0;
		const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(String(defaultTimeStr || '09:00').trim());
		if (timeMatch) {
			const h = Number(timeMatch[1]);
			const m = Number(timeMatch[2]);
			if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
				hours = h;
				minutes = m;
			}
		}

		let baseMs = NaN;
		const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
		const twDateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(str);
		if (isoDateOnly || twDateOnly) {
			const m = (isoDateOnly || twDateOnly)!;
			const year = Number(m[1]);
			const month = Number(m[2]);
			const day = Number(m[3]);
			const localDate = new Date(year, month - 1, day, hours, minutes, 0, 0);
			baseMs = localDate.getTime();
		} else if (/^\d{14,17}$/.test(str)) {
			// Minimal TW 17-digit UTC parser (YYYYMMDDHHmmssSSS)
			const y = Number(str.slice(0, 4));
			const mo = Number(str.slice(4, 6)) - 1;
			const d = Number(str.slice(6, 8));
			const hh = Number(str.slice(8, 10));
			const mm = Number(str.slice(10, 12));
			const ss = Number(str.slice(12, 14));
			const ms = str.length === 17 ? Number(str.slice(14, 17)) : 0;
			const parsed = new Date(Date.UTC(y, mo, d, hh, mm, ss, ms));
			const isEndOfDaySentinel = parsed.getHours() === 23 &&
				parsed.getMinutes() === 59 &&
				parsed.getSeconds() === 59 &&
				parsed.getMilliseconds() === 999;
			if (!isEndOfDaySentinel) {
				return Math.floor(parsed.getTime());
			}
			baseMs = parsed.getTime();
		} else if (/^\d{10,13}$/.test(str)) {
			const num = Number(str);
			baseMs = str.length === 10 ? num * 1000 : num;
		} else {
			const parsed = new Date(str);
			baseMs = parsed.getTime();
		}

		if (!Number.isFinite(baseMs) || baseMs <= 0) return null;
		const offsetMs = (Number(offsetMinutes) || 0) * 60 * 1000;
		return Math.floor(baseMs + offsetMs);
	}

	// Date-only YYYY-MM-DD at default 09:00 local time
	const expected0900 = new Date(2026, 10, 15, 9, 0, 0, 0).getTime();
	assertEquals(parseRuleTriggerAt('2026-11-15'), expected0900);
	assertEquals(parseRuleTriggerAt('20261115'), expected0900);

	// Custom default-time 14:30 and -30 minute offset (fires at 14:00 local time)
	const expected1400 = new Date(2026, 10, 15, 14, 0, 0, 0).getTime();
	assertEquals(parseRuleTriggerAt('2026-11-15', '14:30', -30), expected1400);

	// Full ISO timestamp ignores default-time and applies offset-minutes directly
	const isoMs = Date.parse('2026-11-15T18:00:00Z');
	assertEquals(parseRuleTriggerAt('2026-11-15T18:00:00Z', '09:00', 15), isoMs + 15 * 60 * 1000);

	// TiddlyWiki 17-digit end-of-day sentinel (23:59:59.999 local) applies offset-minutes (-719 -> 12:00:59.999 local)
	const pad = (n: number, w = 2) => String(n).padStart(w, '0');
	const toTw17 = (dt: Date) =>
		`${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}${pad(dt.getUTCHours())}${
			pad(dt.getUTCMinutes())
		}${pad(dt.getUTCSeconds())}${pad(dt.getUTCMilliseconds(), 3)}`;
	const localEndOfDay = new Date(2026, 10, 15, 23, 59, 59, 999);
	assertEquals(
		parseRuleTriggerAt(toTw17(localEndOfDay), '12:00', -719),
		localEndOfDay.getTime() - 719 * 60 * 1000,
	);

	// TiddlyWiki 17-digit timestamp with specific local time (e.g. 15:45:00.000) fires at that exact time (ignoring offset)
	const localSpecific = new Date(2026, 10, 15, 15, 45, 0, 0);
	assertEquals(parseRuleTriggerAt(toTw17(localSpecific), '12:00', -719), localSpecific.getTime());
});

Deno.test('Batch 5 scheduler: concurrent reschedule during slow push delivery preserves new schedule', async () => {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	const token = 'wiki_sched_race_12345678901234567890';
	db.createWiki(token);
	db.updateWikiAuthcode(token, 'auth1');
	const deviceId = 'dev_sched_race_01';
	const deviceSecret = 'secret-sched-race-0001';
	await app.handle(
		new Request('http://example.com/tid.dly', {
			method: 'POST',
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'device_register',
				token,
				authcode: 'auth1',
				deviceId,
				deviceSecret,
			}),
		}),
	);
	const sub = await generateMockBrowserSubscription();
	db.upsertPushSubscription({
		token,
		endpoint: 'https://push.example.net/send/dev-race',
		p256dh: sub.p256dh,
		auth: sub.auth,
		created_at: 1000,
	});
	db.upsertScheduledNotification({
		token,
		schedule_id: 'snoozable-1',
		trigger_at: 5000,
		payload_json: JSON.stringify({ mode: 'plain', notification: { title: 'Old' } }),
		target_endpoint: null,
		created_at: 1000,
	});

	const vapid = await getOrCreateVapidKeys(db);
	const slowFetch: typeof fetch = async () => {
		// Simulate client snoozing/rescheduling the same schedule_id while push fetch is in flight
		await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'sync_schedules',
					token,
					authcode: 'auth1',
					deviceId,
					deviceSecret,
					upserts: [{
						scheduleId: 'snoozable-1',
						triggerAt: 999999999,
						payload: { mode: 'plain', notification: { title: 'Snoozed' } },
					}],
				}),
			}),
		);
		return new Response(null, { status: 201 });
	};

	await tickScheduledNotifications(db, vapid, { nowMs: 6000, fetchFn: slowFetch });
	const remaining = db.listScheduledNotifications(token);
	assertEquals(remaining.length, 1);
	assertEquals(remaining[0].trigger_at, 999999999);
});

Deno.test('scheduler: validates actionable fields and enforces RFC 8291 4 KiB budget on scheduled pushes', async () => {
	const db = new SQLiteDatastore(':memory:');
	const token = 'wiki_sched_rfc8291_123456789012345678';
	db.createWiki(token);
	const sub = await generateMockBrowserSubscription();
	const endpoint = 'https://push.example.net/send/rfc8291';
	db.upsertPushSubscription({
		token,
		endpoint,
		p256dh: sub.p256dh,
		auth: sub.auth,
		created_at: 1000,
	});

	// 1. Oversized plain scheduled payload with actions/tiddlerTitle/snoozeMinutes is truncated cleanly
	db.upsertScheduledNotification({
		token,
		schedule_id: 'sched-plain-big',
		trigger_at: 4000,
		payload_json: JSON.stringify({
			mode: 'plain',
			notification: {
				title: 'Project Review',
				body: 'B'.repeat(4500),
				actions: ['open', 'snooze', 'dismiss'],
				tiddlerTitle: 'Projects/Q4',
				snoozeMinutes: 45,
			},
		}),
		target_endpoint: endpoint,
		created_at: 1000,
	});

	// 2. Oversized encrypted scheduled payload fails validation cleanly without sending
	db.upsertScheduledNotification({
		token,
		schedule_id: 'sched-enc-oversized',
		trigger_at: 4500,
		payload_json: JSON.stringify({
			mode: 'encrypted',
			iv: 'dGVzdGl2MTIzNDU2',
			ct: 'Z'.repeat(4200),
		}),
		target_endpoint: endpoint,
		created_at: 1001,
	});

	const delivered: Uint8Array[] = [];
	const mockFetch: typeof fetch = async (_input, init) => {
		delivered.push(new Uint8Array(await new Response(init?.body).arrayBuffer()));
		return new Response(null, { status: 201 });
	};

	const origErr = console.error;
	console.error = () => {};
	try {
		const vapid = await getOrCreateVapidKeys(db);
		const res = await tickScheduledNotifications(db, vapid, { nowMs: 5000, fetchFn: mockFetch });
		assertEquals(res, { processed: 2, sent: 1, failed: 1, pruned: 0 });
	} finally {
		console.error = origErr;
	}

	assertEquals(delivered.length, 1);
	assertEquals(delivered[0].byteLength <= 4096, true);
	const decrypted = JSON.parse(
		await decryptWebPushPayload(delivered[0], sub.keyPair.privateKey, sub.pubRaw, sub.authBytes),
	);
	assertEquals(decrypted.notification.tiddlerTitle, 'Projects/Q4');
	assertEquals(decrypted.notification.snoozeMinutes, 45);
	assertEquals(decrypted.notification.actions.length, 3);
	assertEquals(decrypted.notification.body.endsWith('...'), true);
});

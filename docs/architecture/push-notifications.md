# Web Push Notifications & Developer Guide

**TiddlyPWA** includes a zero-dependency Web Push notification engine (RFC 8292 VAPID + RFC 8291 `aes128gcm`) and a **three-tier extension system** for authoring push notifications inside your own TiddlyWiki or TiddlyWiki plugins.

---

## 1. Enabling Push Notifications in Your Wiki

Before authoring notifications, enable Web Push on your device:

1. Ensure your TiddlyPWA wiki is synced with a TiddlyPWA server (`$:/ControlPanel` -> **Storage and Sync** -> **Synchronization**).
2. Open the **Push Notifications** tab in the TiddlyPWA Control Panel (`$:/plugins/mblackman/tiddlypwa/config-push`).
3. Click **Enable Push Notifications on This Device** and grant browser notification permission.
4. Click **Send Test Push** to verify end-to-end delivery.

> **Browser Requirements**: Web Push requires a Secure Context (`https://` in production, or `http://localhost` / `http://127.0.0.1` during local development). On iOS/iPadOS, the wiki must first be added to the Home Screen.

---

## 2. Choosing the Right Notification Tier

TiddlyPWA provides three complementary tiers depending on how your notification is triggered:

| Tier       | Mechanism                      | Where It Runs                                                      | Payload Privacy                                                    | Default Delivery Scope                 | Best For                                                                                                    |
| :--------- | :----------------------------- | :----------------------------------------------------------------- | :----------------------------------------------------------------- | :------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| **Tier 1** | `module-type: pwa-watcher`     | Server (Sandboxed Deno Worker on cron schedule)                    | Plaintext on server (encrypted in transit via RFC 8291)            | All subscribed devices for the wiki    | Polling external websites, RSS/Atom feeds, JSON APIs, or price/deal trackers while your devices are offline |
| **Tier 2** | `$:/tags/NotificationRule`     | Evaluated on client when tiddlers change; scheduled on server      | **Zero-knowledge** (`AES-GCM-256` encrypted with client `pushKey`) | All subscribed devices for the wiki    | Due dates, task reminders, calendar events, and recurring review prompts driven by tiddler fields           |
| **Tier 3** | `tm-pwa-schedule-notification` | Triggered on client via wikitext button or JS; scheduled on server | **Zero-knowledge** (`AES-GCM-256` encrypted with client `pushKey`) | Current device only (or `scope="all"`) | Interactive timers, Pomodoro alerts, snooze buttons, and one-off reminders                                  |

---

## 3. Tier 1: Sandboxed Server Watchers (`module-type: pwa-watcher`)

Tier 1 watchers are JavaScript ES module tiddlers that you write in your TiddlyWiki. When you create or edit a watcher tiddler, TiddlyPWA signs its code hash and configuration with your client-side Ed25519 key (`watcherSignKey`) and syncs it to the server.

The server executes your watcher on its cron schedule inside an **isolated, zero-permission Deno Worker** (all permissions explicitly `false`, 8-second default timeout, concurrency capped at `MAX_CONCURRENT_WATCHERS = 2` with per-watcher in-flight deduplication) and proxies outbound HTTP requests only to exact hostnames listed in `allowed-hosts` (with DNS/IP SSRF validation).

### 3.1 Watcher Tiddler Fields

Create a tiddler with `type: application/javascript` and `module-type: pwa-watcher`:

| Field           | Required | Description                                                                                                                                                                                                                       |
| :-------------- | :------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`          | **Yes**  | Must be `application/javascript`.                                                                                                                                                                                                 |
| `module-type`   | **Yes**  | Must be `pwa-watcher`. (TiddlyPWA automatically excludes `pwa-watcher` tiddlers from browser boot execution and reload warnings.)                                                                                                 |
| `watcher-id`    | **Yes**  | Unique identifier for this watcher (e.g., `myplugin.hn.rss`). Used to scope persistent server state (`state_json`, max 64 KiB).                                                                                                   |
| `schedule-cron` | **Yes**  | Standard 5-field cron expression (`minute hour day-of-month month day-of-week`, e.g., `0 */6 * * *` for every 6 hours, or `*/15 * * * *` for every 15 minutes). Evaluated in your browser's IANA timezone (synced automatically). |
| `allowed-hosts` | **Yes**  | Comma- or whitespace-separated list of exact allowed outbound hostnames (e.g., `news.ycombinator.com, api.github.com`). Subdomains must be listed explicitly.                                                                     |
| `config-filter` | No       | TiddlyWiki filter selecting tiddlers to snapshot and pass into `items` on the server (e.g., `[tag[Watchlist]!has[draft.of]]`).                                                                                                    |
| `enabled`       | No       | Set to `no` or `false` to disable the watcher on the server without deleting the tiddler. Defaults to enabled (`yes`).                                                                                                            |

### 3.2 Module Contract: `export async function evaluate(items, host)`

Your watcher tiddler must export an async `evaluate(items, host)` function:

```javascript
export async function evaluate(items, host) {
	// items: Array<{ title: string, fields: Record<string, string> }> (tiddlers matched by config-filter)
	return [];
}
```

### 3.3 The `host` Scraping & State API

Inside `evaluate(items, host)`, the `host` object provides helpers:

- **`await host.fetch(url, options?)`**
  Fetches an HTTP/HTTPS `GET` URL whose hostname matches `allowed-hosts` (follows up to 3 redirects manually, re-validating each hop; pins resolved IP for `http:` requests to prevent DNS-rebinding TOCTOU). When `options.cacheKey` is supplied, automatically sends cached `If-None-Match` (`ETag`) and `If-Modified-Since` (`Last-Modified`) headers from previous runs.
  - `options`: `{ cacheKey?: string, headers?: Record<string, string> }` (`host`, `authorization`, and `cookie` headers are stripped).
  - Returns:
    ```ts
    {
    	ok: boolean; // true if status is 200..299 (false on 304 Not Modified)
    	status: number; // HTTP status code
    	notModified: boolean; // true if server returned 304 Not Modified
    	body: string; // Response text (up to 2 MiB)
    	headers: Record<string, string>;
    }
    ```
- **`await host.extractJsonLd(html, schemaType?)`**
  Extracts and parses all `<script type="application/ld+json">` blocks from an HTML string (flattening `@graph` arrays). If `schemaType` is provided (e.g., `'Product'` or `'Book'`), filters to matching `@type` objects.
- **`await host.queryHtml(html, cssSelector)`**
  Parses HTML using the built-in zero-dependency HTML/CSS selector engine inside the worker and returns an array of matching elements:
  `Array<{ tag: string, text: string, html: string, attrs: Record<string, string> }>`.
- **`await host.parseXml(xml)`**
  Parses RSS 1.0/2.0 (`<item>`) or Atom (`<entry>`) XML feeds and returns:
  `{ feedTitle: string, items: Array<{ title, link, id, guid, pubDate, summary, description, content }> }`.
- **`host.matchRegex(str, pattern, flags?)`**
  Runs `new RegExp(pattern, flags).exec(str)` and returns the regex match array (or `null`).
- **`await host.getState(key)` / `await host.setState(key, value)`**
  Reads or updates a key in the watcher's persistent server-side `state_json` (capped at `64 KiB`, committed transactionally only when the run succeeds).

### 3.4 Return Value Contract

`evaluate(items, host)` returns an array of result objects (up to 25 per run). Each item can send a push notification (envelope capped at `4096` bytes), stage a tiddler patch/creation (capped at `64 KiB`) for the next wiki sync, or attach deferred patches to notification action buttons:

```javascript
return [
	{
		// Optional: target title if patching a specific tiddler from items
		itemTitle: 'My Tracked Item',

		// Optional: send a Web Push notification
		notify: {
			title: 'Price Drop Alert',
			body: 'Now $9.99 (target: $12.00)',
			tag: 'price-drop:item-1',
			// Click behavior (choose one):
			navigateTo: 'My Tracked Item', // Open this tiddler in TiddlyWiki
			// openUrl: 'https://example.com/p', // Or open an external URL directly
			// clickAction: 'none',              // Or only focus the wiki without navigating
			actions: [
				{ action: 'mark-bought', title: 'Mark Bought' },
				{ action: 'open-store', title: 'Open Store' },
			],
		},

		// Optional: automatically patch `itemTitle` (or `patchTarget.title`) on next wiki sync
		patchTarget: {
			title: 'My Tracked Item',
			fields: { 'current-price': '9.99', 'last-checked': '20261025120000000' },
		},

		// Optional: automatically create a new tiddler on next wiki sync
		createTiddler: {
			title: 'Clipped Article',
			text: 'Article summary...',
			tags: ['Inbox', 'Clipped'],
			fields: { 'source-url': 'https://example.com/article' },
		},

		// Optional: run patches or open URLs ONLY when the user clicks a specific action button
		actionPatches: {
			'mark-bought': {
				patchTarget: {
					title: 'My Tracked Item',
					fields: { status: 'bought' },
				},
			},
			'open-store': {
				openUrl: 'https://example.com/p',
			},
		},
	},
];
```

### 3.5 Complete Tier 1 Example: RSS Feed Watcher

Create a tiddler titled `$:/config/my-watchers/hn-rss.js` with the following fields:

- `type`: `application/javascript`
- `module-type`: `pwa-watcher`
- `watcher-id`: `demo.hn.rss`
- `schedule-cron`: `0 * * * *`
- `allowed-hosts`: `news.ycombinator.com`
- `enabled`: `yes`

```javascript
export async function evaluate(_items, host) {
	const res = await host.fetch('https://news.ycombinator.com/rss', { cacheKey: 'hn-rss' });
	if (!res.ok || res.notModified || !res.body) return [];

	const feed = await host.parseXml(res.body);
	if (!feed || !feed.items || !feed.items.length) return [];

	const top = feed.items[0];
	const seenGuid = await host.getState('lastSeenGuid');
	if (seenGuid === top.guid) return [];

	await host.setState('lastSeenGuid', top.guid);

	const tiddlerTitle = 'HN: ' + top.title;
	return [
		{
			notify: {
				title: 'Top HN Story',
				body: top.title,
				tag: 'hn-top-story',
				openUrl: top.link, // Clicking the notification opens the external story URL
				actions: [
					{ action: 'open-tiddler', title: 'Open in Wiki' },
				],
			},
			createTiddler: {
				title: tiddlerTitle,
				text: 'Source: ' + top.link + '\n\n' + (top.description || ''),
				tags: ['HN', 'Clipped'],
				fields: {
					'source-url': top.link,
					'pub-date': top.pubDate || '',
				},
			},
			actionPatches: {
				'open-tiddler': {
					navigateTo: tiddlerTitle,
				},
			},
		},
	];
}
```

### 3.6 Testing & Debugging Watchers

- **Local CLI Test Harness (`deno task test:watcher`)**: Author and debug `module-type: pwa-watcher` modules offline without a running sync server or push subscription. The CLI runs your watcher through the exact same zero-permission `runSandboxedWatcher` isolate (`server/watcher_runner.ts`) used in production:
  ```bash
  deno task test:watcher \
    --watcher scripts/fixtures/sample-watcher.js \
    --fixtures path/to/tiddlers.json \
    --now 2026-10-25T09:00:00Z \
    --json
  ```
  - `--watcher <path>` / `-w <path>` (required): Path to a watcher JavaScript ES module file (`.js`) or a `.tid` tiddler file (headers such as `allowed-hosts` are extracted automatically).
  - `--fixtures <tiddlers.json>` / `-f <tiddlers.json>` (optional): Path to a JSON array of `{ title, fields }` objects or flat TiddlyWiki tiddler JSON objects normalized into `WatchedItem[]`.
  - `--now <ISO>` (optional): Deterministic ISO-8601 timestamp passed as `nowMs` and seeded into `host.getState('now')` for evaluating due-date or threshold logic.
  - `--allowed-hosts <csv>` (optional): Comma-separated list of allowed outbound hostnames (overrides or supplements `.tid` headers).
  - `--timeout <ms>` (optional): Execution timeout in milliseconds (defaults to the production sandbox timeout).
  - `--json` (optional): Emit machine-readable JSON (`{ ok, watcherPath, fixturesPath, allowedHosts, now, durationMs, itemCount, resultCount, notifications, stagedPatches, nextState, results, error, sandboxViolation }`).
  - Exit codes: `0` on success, `1` on runtime error or sandbox violation (e.g., attempting `Deno.readTextFile`, `Deno.env.get`, direct `fetch`, disallowed `host.fetch`, or infinite loops), and `2` on missing `--watcher`.
  - See `scripts/fixtures/sample-watcher.js` for a deterministic offline reference watcher evaluating `due-date`/`due` and numeric `threshold` vs `current-value`/`value` fields with `host.getState`/`host.setState` and actionable notification output.
- **Control Panel**: Open `$:/ControlPanel` -> **Storage and Sync** -> **Push Notifications**. Under **Registered Server Watchers**, click **Run Now** next to any watcher to execute it immediately on the server (ignoring its cron schedule) and view `lastRunAt` or `lastError`.
- **Wikitext Button**: Trigger a watcher from anywhere in your wiki using `<$action-sendmessage>`:
  ```tid
  <$button>
    <$action-sendmessage $message="tm-pwa-run-watcher" watcher-id="demo.hn.rss"/>
    Run HN Watcher Now
  </$button>
  ```

---

## 4. Tier 2: Declarative Due-Date Rules (`$:/tags/NotificationRule`)

Tier 2 lets you schedule notifications purely declaratively from TiddlyWiki filters and date fields, without writing any JavaScript.

Whenever tiddlers matching a rule change, TiddlyPWA computes the firing timestamp on the client, encrypts the notification payload using your client-side `pushKey` (`AES-GCM-256`), and syncs the encrypted schedule to the server. **The server only knows _when_ to send the push, never the tiddler title or notification text.**

### 4.1 Notification Rule Tiddler Fields

Create a tiddler tagged `$:/tags/NotificationRule` with the following fields:

| Field            | Required | Description                                                                                                                                            |
| :--------------- | :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tags`           | **Yes**  | Must include `$:/tags/NotificationRule`.                                                                                                               |
| `rule-id`        | No       | Stable identifier for the rule (defaults to the rule tiddler's `title`).                                                                               |
| `filter`         | **Yes**  | TiddlyWiki filter selecting tiddlers to schedule (e.g., `[tag[Task]!tag[Done]has[due]]`).                                                              |
| `date-field`     | No       | Field on each matched tiddler containing the due date/time (defaults to `due`).                                                                        |
| `default-time`   | No       | Local time of day (`HH:mm`, 24-hour format) used when `date-field` contains a date-only value without a time component. Defaults to `09:00`.           |
| `offset-minutes` | No       | Integer minutes added to the parsed date/time (e.g., `-30` to notify 30 minutes before a deadline, or `0` for exact time). Defaults to `0`.            |
| `title-template` | No       | Notification title template. Supports `{{!!title}}` and `{{!!field}}` placeholders. Defaults to `{{!!title}}`.                                         |
| `body-template`  | No       | Notification body template. Supports `{{!!field}}` placeholders (e.g., `Due: {{!!due}}`).                                                              |
| `navigate-to`    | No       | Tiddler title template to open in TiddlyWiki when clicked (defaults to `{{!!title}}` unless `open-url`, `url-field`, or `click-action="none"` is set). |
| `url-field`      | No       | Field name on the matched tiddler containing an external URL to open when clicked (e.g., `url` or `source-url`).                                       |
| `open-url`       | No       | Explicit URL template (e.g., `{{!!url}}`) to open when the notification is clicked.                                                                    |
| `click-action`   | No       | `'navigate'` (default), `'url'`, or `'none'` (focus/open wiki without navigating).                                                                     |
| `actions-json`   | No       | Optional JSON array of notification action buttons (e.g., `[{"action":"complete","title":"Mark Done"}]`).                                              |
| `enabled`        | No       | Set to `no` or `false` to disable the rule. Defaults to `yes`.                                                                                         |

### 4.2 Supported Date Formats in `date-field`

TiddlyPWA automatically parses any of the following formats in your tiddler's `date-field`:

1. **TiddlyWiki 14- or 17-digit UTC timestamps**: `YYYYMMDDHHmmss` or `YYYYMMDDHHmmssSSS` (e.g., `20261025153000000`).
2. **Date-only strings** (interpreted in your local timezone at `default-time`, which defaults to `09:00`):
   - `YYYY-MM-DD` (e.g., `2026-10-25`)
   - `YYYYMMDD` (e.g., `20261025`)
3. **ISO 8601 date-time strings**: e.g., `2026-10-25T15:30:00` or `2026-10-25T21:30:00Z`.

### 4.3 Complete Tier 2 Example: Task Due Reminder Rule

1. Create a rule tiddler titled `$:/config/notification-rules/tasks-due`:
   - `tags`: `$:/tags/NotificationRule`
   - `rule-id`: `tasks-due`
   - `filter`: `[tag[Task]!tag[Done]has[due]]`
   - `date-field`: `due`
   - `default-time`: `09:00`
   - `offset-minutes`: `-15`
   - `title-template`: `Task Due Soon: {{!!title}}`
   - `body-template`: `{{!!caption}} (Due {{!!due}})`

2. Any tiddler tagged `Task` with a `due` field set in the future (within the next 30 days) is automatically encrypted and scheduled on the server. When you add the `Done` tag or delete the tiddler, the scheduled notification is automatically cancelled.

### 4.4 Visual Rule Builder, Live Dry-Run Preview & Push Diagnostics

You do not need to author `$:/tags/NotificationRule` tiddlers by hand. Open `$:/ControlPanel` -> **Storage and Sync** -> **Push Notifications** (or open `$:/plugins/mblackman/tiddlypwa/config-push` directly) to use the built-in `<$tiddlypwa-push-rules>` widget (`plugins/tiddlypwa/push_rule_widget.js`):

- **Visual Rule Builder**: Guided form for configuring the rule title/ID, TiddlyWiki filter expression (default `[tag[Task]!tag[Done]has[due]]`), `date-field` (default `due`), `default-time` (`09:00`), `offset-minutes` lead time, `title-template`, `body-template`, and an optional toggle to attach standard actionable notification buttons (`Open` and `Snooze`). Saving writes a standard `$:/tags/NotificationRule` tiddler into `$tw.wiki` (preserving client-side zero-knowledge encryption on sync). Existing rules are listed with inline edit, enable/disable, and delete controls.
- **Live Dry-Run Next-5 Preview**: As you edit any field, `evaluateRuleDryRun()` evaluates the filter and date fields against the current `$tw.wiki` store and displays up to the next 5 upcoming trigger timestamps in chronological order alongside their rendered title and body previews, plus inline validation feedback for malformed filters or unparseable date values.
- **Push Diagnostics Panel**: Displays live browser push readiness, including Service Worker registration/controller state, PushManager/VAPID support, `Notification.permission` state, active subscription status, and a **Send Test Notification** action. The visual rule builder and diagnostics panel remain accessible even before a remote sync server is configured so rules can be authored and previewed locally.

---

## 5. Tier 3: Ad-Hoc Widget Messages (`tm-pwa-schedule-notification`)

Tier 3 lets wikitext buttons, macros, or JavaScript modules schedule or cancel one-off notifications on the fly. Like Tier 2, Tier 3 payloads are encrypted client-side with `pushKey` before leaving the browser.

### 5.1 Scheduling a Notification (`tm-pwa-schedule-notification`)

Send `tm-pwa-schedule-notification` via `<$action-sendmessage>` or `$tw.rootWidget.dispatchEvent`:

| Parameter (Wikitext / JS)        | Required                            | Description                                                                                                                     |
| :------------------------------- | :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `id` / `schedule-id`             | **Yes**                             | Unique schedule identifier (e.g., `pomodoro-timer`). Re-using an `id` replaces any pending notification with the same ID.       |
| `delay-seconds` / `delaySeconds` | One of `delay-seconds` or `fire-at` | Number of seconds from now to fire the notification (e.g., `1500` for 25 minutes).                                              |
| `fire-at` / `fireAt`             | One of `delay-seconds` or `fire-at` | Exact firing time as epoch milliseconds, ISO timestamp, or TiddlyWiki 14/17-digit date string.                                  |
| `title`                          | **Yes**                             | Notification title text.                                                                                                        |
| `body`                           | No                                  | Notification body text.                                                                                                         |
| `navigate-to` / `navigateTo`     | No                                  | Tiddler title to open in TiddlyWiki when the notification is clicked.                                                           |
| `open-url` / `openUrl`           | No                                  | External URL to open when the notification is clicked.                                                                          |
| `click-action` / `clickAction`   | No                                  | `'navigate'`, `'url'`, or `'none'`.                                                                                             |
| `scope`                          | No                                  | `'device'` (default - sends only to the current browser/device) or `'all'` (broadcasts to all subscribed devices on this wiki). |
| `tag`                            | No                                  | Notification replacement tag (defaults to `id`).                                                                                |
| `actions`                        | No                                  | JSON string or array of `{ action, title }` buttons.                                                                            |
| `hook-data` / `hookData`         | No                                  | JSON string or object passed to `th-pwa-notification-action` hook handlers when clicked.                                        |

#### Wikitext Example

```tid
<$button>
  <$action-sendmessage
    $message="tm-pwa-schedule-notification"
    id="pomodoro-timer"
    delay-seconds="1500"
    title="Pomodoro Complete!"
    body="25 minutes elapsed - time for a 5 minute break."
    navigate-to="Pomodoro Tracker"
  />
  Start 25m Pomodoro
</$button>

<$button>
  <$action-sendmessage
    $message="tm-pwa-cancel-notification"
    id="pomodoro-timer"
  />
  Cancel Pomodoro
</$button>
```

#### JavaScript Example

```javascript
$tw.rootWidget.dispatchEvent({
	type: 'tm-pwa-schedule-notification',
	paramObject: {
		id: 'review-reminder:Note1',
		delaySeconds: '3600',
		title: 'Review Note1',
		body: 'Scheduled 1-hour spaced repetition check',
		navigateTo: 'Note1',
		scope: 'all',
		actions: JSON.stringify([
			{ action: 'snooze-1h', title: 'Snooze 1h' },
			{ action: 'mark-reviewed', title: 'Done' },
		]),
		hookData: JSON.stringify({ tiddler: 'Note1' }),
	},
});
```

### 5.2 Handling Notification Action Clicks in JavaScript (`th-pwa-notification-action`)

When a user clicks a notification or one of its action buttons, the service worker focuses/opens the wiki and dispatches the TiddlyWiki hook `th-pwa-notification-action`. Any plugin can register a hook handler to react:

```javascript
$tw.hooks.addHook('th-pwa-notification-action', function (event) {
	// event.action: string ('default' for main notification body click, or custom action ID)
	// event.tag: string
	// event.navigateTo: string | null
	// event.openUrl: string | null
	// event.clickAction: string | null
	// event.hookData: any
	if (event.action === 'mark-reviewed' && event.hookData?.tiddler) {
		const title = event.hookData.tiddler;
		const existing = $tw.wiki.getTiddler(title);
		if (existing) {
			$tw.wiki.addTiddler(new $tw.Tiddler(existing, { reviewed: 'yes' }, $tw.wiki.getModificationFields()));
		}
	}
});
```

### 5.3 Actionable Notification Buttons & Service Worker Lifecycle (`src/client/shared/push_actions.ts`, `src/client/entries/sw.ts`)

TiddlyPWA provides first-class actionable notification buttons (`open`, `snooze`, `dismiss`) backed by shared normalization helpers in `src/client/shared/push_actions.ts` and handled inside `src/client/entries/sw.ts`:

- **`buildNotificationOptions(payload)`**: Normalizes decrypted or plaintext Web Push payloads into `ServiceWorkerRegistration.showNotification` options with optional `actions` (`open`, `snooze`, `dismiss`) while preserving `navigateTo`, `tiddlerTitle`, `openUrl`, `clickAction`, `snoozeMinutes`, and `actionPatches`.
- **`resolveNotificationClick({ action, data })`**: Maps a `notificationclick` event to a structured intent:
  - **`open` (or default body click)**: Returns `{ intent: 'open-tiddler', tiddlerTitle, navigateTo }`. The Service Worker focuses an existing wiki client window (or opens the clean cached app URL) and sends a `postMessage` (`{ op: 'push-click', intent: 'open-tiddler', tiddlerTitle, navigateTo, clickEvent }`). Secrets and tiddler titles are never placed in URL hashes or query strings.
  - **`snooze`**: Returns `{ intent: 'snooze', tiddlerTitle, snoozeMinutes }` (defaulting to `DEFAULT_SNOOZE_MINUTES = 60` unless `snoozeMinutes` is specified in `data`). The Service Worker posts `{ op: 'push-snooze', intent: 'snooze', message: 'tm-pwa-schedule-notification', snoozeMinutes, triggerAt, tiddlerTitle, navigateTo, snoozeEvent }` to an active wiki client without focusing or opening a window, or persists to IndexedDB (`pendingSnoozes`) and displays a snooze confirmation notification when no client window is open.
  - **`dismiss`**: Returns `{ intent: 'dismiss' }`. The Service Worker closes the notification cleanly without focusing or opening any browser tab (`clients.openWindow` is never called) and without queuing pending clicks.
  - External URLs (`openUrl`) and custom `actionPatches` remain supported alongside the built-in actions.

---

## 6. Security, SSRF, Payload Limits & Scheduler Fan-Out Safeguards

1. **VAPID & RFC 8291 Web Push (`server/webpush.ts`, `server/scheduler.ts`)**:
   - On first start, the server generates an ECDSA P-256 VAPID keypair and stores it in SQLite (`server_config`).
   - All push payloads are encrypted per subscription using ECDH P-256 + HKDF-SHA-256 + AES-128-GCM (`aes128gcm` content encoding, RFC 8291).
   - **RFC 8291 4 KiB Payload Limit**: Web Push services enforce `MAX_WEBPUSH_ENCRYPTED_BYTES = 4096`. Accounting for the 86-byte `aes128gcm` header, 1-byte padding delimiter, and 16-byte AES-GCM authentication tag (`RFC8291_AES128GCM_OVERHEAD_BYTES = 103`), plaintext envelopes must fit within `MAX_WEBPUSH_PLAINTEXT_BYTES = 3993` bytes. `validateAndPrepareWebPushPayload()` in `server/webpush.ts` (also enforced in `encryptWebPushPayload`, `sendWebPushNotification`, and `tickScheduledNotifications`) validates payload budgets before encryption, safely truncating oversized plaintext `body` text at UTF-8 boundaries or throwing a clear validation error for oversized opaque encrypted blobs instead of failing silently at the push service.
   - Both subscription registration (`push_subscribe`) and delivery (`sendWebPushNotification`) validate push endpoint URLs via `validatePublicEndpointUrl()` (HTTPS only, no credentials, blocks `localhost`/`.local`/`.internal`, loopback, RFC 1918, CGNAT `100.64.0.0/10`, link-local/cloud metadata `169.254.0.0/16`, IPv6 ULA/link-local/mapped-v4, with `redirect: 'manual'` and a 10-second timeout).
   - Stale subscriptions (`404 Not Found` / `410 Gone`) are pruned automatically.
2. **Client-Side Zero-Knowledge Encryption for Tiers 2 & 3**:
   - The client derives an `AES-GCM-256` `pushKey` from `basebits` via HKDF (`salt: "tiddly.pwa.push"`).
   - `pushKey` is stored as a non-extractable `CryptoKey` in a scope-keyed IndexedDB (`tiddlypwa-push:<scopePathname>`) accessible to `sw.js`.
   - Tier 2 and Tier 3 notification titles, bodies, URLs, and actions are encrypted before leaving the client and decrypted inside `sw.js` upon receipt.
3. **Ed25519 Signed Watchers & Zero-Permission Deno Sandbox (`server/watcher_runner.ts`)**:
   - The client derives a deterministic Ed25519 signing keypair from `basebits` via HKDF (`salt: "tiddly.pwa.watchers.ed25519"`).
   - Every `sync_watchers`, scheduled cron tick, and `run_watcher` request verifies the code SHA-256 hash and Ed25519 signature against the wiki's pinned `watcher_pubkey`.
   - Watchers execute in a `new Worker(..., { deno: { permissions: { read: false, write: false, net: false, env: false, run: false, ffi: false, sys: false, import: false } } })` isolate.
   - `host.fetch()` validates every URL and redirect hop (max 3) against exact `allowed-hosts` entries, resolves DNS via `Deno.resolveDns` to block private/reserved/metadata IPs, pins resolved IPs for `http:` requests, and caps responses at `2 MiB`.
4. **Scheduler Fan-Out Caps & Graceful Shutdown (`server/scheduler.ts`, `server/sqlite.ts`)**:
   - **Per-wiki subscription cap**: `enforcePushSubscriptionCap(token, 32)` limits each wiki to at most 32 active push subscriptions (evicting oldest entries).
   - **Batched delivery fan-out**: `broadcastWikiPush()` dispatches pushes in bounded batches of `8` concurrent requests (`BATCH_SIZE = 8`).
   - **Watcher worker pool**: Concurrent watcher worker isolates are capped at `MAX_CONCURRENT_WATCHERS = 2`, with per-watcher deduplication preventing overlapping runs of the same watcher.
   - **Pending patch retention**: Daily maintenance (`runMaintenance`) prunes pending watcher patches older than 30 days and enforces a cap of `200` pending patches per wiki.
   - **Graceful shutdown**: `startSchedulerLoop()` exposes `stop()` which `server/run.ts` invokes on `SIGTERM`/`SIGINT` before draining HTTP connections and checkpointing SQLite.

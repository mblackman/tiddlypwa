import type { AdminApiClient } from '../api.ts';
import type { AdminDbGcResult, AdminDbVerifyResult, AdminMaintenanceResult, AdminServerStatus } from '../types.ts';
import { confirmAction, showToast } from '../ui.ts';
import { copyText, el, formatBytes, formatDate, formatDuration } from '../utils.ts';

function kvList(rows: Array<[string, string | Node]>): HTMLElement {
	const dl = el('dl', { className: 'kv-list' });
	for (const [k, v] of rows) {
		dl.append(
			el('dt', {}, [k]),
			el('dd', {}, [typeof v === 'string' ? v : v]),
		);
	}
	return dl;
}

export class ServerView {
	#api: AdminApiClient;

	constructor(api: AdminApiClient) {
		this.#api = api;
		this.#wireEvents();
	}

	#wireEvents(): void {
		document.getElementById('server-refresh-btn')?.addEventListener('click', () => {
			void this.refresh();
		});

		const backupBtn = document.getElementById('op-backup-btn') as HTMLButtonElement | null;
		backupBtn?.addEventListener('click', async () => {
			backupBtn.disabled = true;
			try {
				const res = await this.#api.downloadBackup();
				if (!res) return;
				const url = URL.createObjectURL(res.blob);
				const a = document.createElement('a');
				a.href = url;
				a.download = res.filename;
				document.body.appendChild(a);
				a.click();
				a.remove();
				globalThis.setTimeout(() => URL.revokeObjectURL(url), 5000);

				const copyHashBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, ['Copy SHA-256']);
				copyHashBtn.addEventListener('click', async () => {
					const ok = await copyText(res.sha256);
					showToast(ok ? 'Backup SHA-256 copied.' : 'Copy failed.', ok ? 'ok' : 'error');
				});
				this.#renderOutput('Online Backup Downloaded', 'ok', [
					kvList([
						['Filename', res.filename],
						['Size', `${formatBytes(res.sizeBytes)} (${res.sizeBytes.toLocaleString()} bytes)`],
						['SHA-256', el('span', { className: 'mono break-all' }, [res.sha256 || '-'])],
					]),
					el('div', { className: 'btn-row' }, [copyHashBtn]),
				]);
				showToast(`Backup downloaded (${formatBytes(res.sizeBytes)}).`, 'ok');
			} finally {
				backupBtn.disabled = false;
			}
		});

		const verifyBtn = document.getElementById('op-verify-btn') as HTMLButtonElement | null;
		verifyBtn?.addEventListener('click', async () => {
			verifyBtn.disabled = true;
			try {
				const res = await this.#api.rpc<AdminDbVerifyResult>('admin_db_verify');
				if (!res) return;
				this.#renderOutput(
					res.ok ? 'Database Integrity Check Passed' : 'Database Integrity Issues Detected',
					res.ok ? 'ok' : 'error',
					[
						kvList([
							['Checked At', formatDate(res.checkedAt)],
							['PRAGMA integrity_check', res.integrityCheck.join('; ') || 'ok'],
							['Foreign Key Violations', String(res.foreignKeyViolations.length)],
						]),
					],
				);
				showToast(res.ok ? 'SQLite integrity check passed.' : 'Integrity check found issues.', res.ok ? 'ok' : 'error');
			} finally {
				verifyBtn.disabled = false;
			}
		});

		const maintBtn = document.getElementById('op-maint-btn') as HTMLButtonElement | null;
		maintBtn?.addEventListener('click', async () => {
			maintBtn.disabled = true;
			try {
				const res = await this.#api.rpc<AdminMaintenanceResult>('admin_run_maintenance');
				if (!res) return;
				this.#renderOutput('Daily Maintenance Completed', 'ok', [
					kvList([
						['Completed At', formatDate(res.ranAt)],
						['Expired Trash Payloads Stripped', String(res.strippedTrash)],
						['Old Tombstones Pruned', String(res.prunedTombstones)],
						['Expired Shares Pruned', String(res.prunedShares)],
						['Stale Watcher Patches Pruned', String(res.prunedPatches)],
						['Expired Pairing Sessions Pruned', String(res.prunedPairingSessions)],
					]),
				]);
				showToast('Daily maintenance completed.', 'ok');
				await this.refresh();
			} finally {
				maintBtn.disabled = false;
			}
		});

		const gcDryBtn = document.getElementById('op-gc-dry-btn') as HTMLButtonElement | null;
		gcDryBtn?.addEventListener('click', async () => {
			gcDryBtn.disabled = true;
			try {
				const res = await this.#api.rpc<AdminDbGcResult>('admin_db_gc', { dryRun: true, vacuum: false });
				if (!res) return;
				this.#renderGcOutput(res);
				showToast(`GC preview: ${res.totalOrphanedChildRows} orphaned row(s) found.`, 'info');
			} finally {
				gcDryBtn.disabled = false;
			}
		});

		const gcVacBtn = document.getElementById('op-gc-vacuum-btn') as HTMLButtonElement | null;
		gcVacBtn?.addEventListener('click', async () => {
			const { confirmed } = await confirmAction({
				title: 'Run Garbage Collection & VACUUM',
				message:
					'This removes any orphaned child rows and runs SQLite VACUUM + WAL checkpoint. Large databases may briefly pause writes while vacuuming.',
				confirmLabel: 'Run GC + Vacuum',
				destructive: false,
			});
			if (!confirmed) return;
			gcVacBtn.disabled = true;
			try {
				const res = await this.#api.rpc<AdminDbGcResult>('admin_db_gc', { dryRun: false, vacuum: true });
				if (!res) return;
				this.#renderGcOutput(res);
				showToast('GC and VACUUM completed.', 'ok');
				await this.refresh();
			} finally {
				gcVacBtn.disabled = false;
			}
		});
	}

	#renderGcOutput(res: AdminDbGcResult): void {
		const rows: Array<[string, string]> = [
			['Mode', res.dryRun ? 'Preview (dry-run)' : (res.vacuumed ? 'Applied + VACUUM' : 'Applied')],
			['Orphaned Child Rows', String(res.totalOrphanedChildRows)],
			['DB Size Before', res.sizeBeforeBytes !== null ? formatBytes(res.sizeBeforeBytes) : '-'],
			['DB Size After', res.sizeAfterBytes !== null ? formatBytes(res.sizeAfterBytes) : '-'],
		];
		for (const [table, count] of Object.entries(res.orphanedChildRows)) {
			if (count > 0) rows.push([`Table: ${table}`, String(count)]);
		}
		this.#renderOutput(res.dryRun ? 'Garbage Collection Preview' : 'Garbage Collection Applied', 'ok', [kvList(rows)]);
	}

	#renderOutput(title: string, kind: 'ok' | 'error', children: Node[]): void {
		const box = document.getElementById('ops-output');
		if (!box) return;
		box.hidden = false;
		box.className = `ops-output ops-output-${kind}`;
		box.replaceChildren(el('h3', {}, [title]), ...children);
	}

	async refresh(): Promise<void> {
		const status = await this.#api.rpc<AdminServerStatus>('admin_server_status');
		if (!status) return;
		const grid = document.getElementById('server-telemetry-grid');
		if (!grid) return;

		const appHtmlInfo = status.defaultAppFiles['app.html'];
		const swInfo = status.defaultAppFiles['sw.js'];
		const runtimeCard = el('section', { className: 'card' }, [
			el('h2', {}, ['Runtime & Config']),
			kvList([
				['Uptime', formatDuration(status.uptimeMs)],
				['TiddlyWiki App', `v${status.defaultAppVersion}`],
				[
					'App Bundle',
					appHtmlInfo
						? `${formatBytes(appHtmlInfo.brotliBytes)} br (${formatBytes(appHtmlInfo.rawBytes)} raw)`
						: 'Not loaded',
				],
				[
					'Service Worker',
					swInfo ? `${formatBytes(swInfo.brotliBytes)} br (${formatBytes(swInfo.rawBytes)} raw)` : 'Not loaded',
				],
				[
					'Default Wiki Template',
					status.defaultTemplate
						? `${status.defaultTemplate.name} (${status.defaultTemplate.templateCount} uploaded)`
						: 'Default Empty (TiddlyWiki 5)',
				],
				['Base Path', status.basepath || '/'],
				['Admin Host', status.adminHost || 'Any non-notebook host'],
				[
					'CORS Policy',
					status.corsMode === 'allowlist'
						? `Allowlist (${status.corsOrigins?.length ?? 0} + custom domains)`
						: status.corsMode === 'same-origin'
						? 'Same-origin'
						: status.corsOrigin,
				],
				[
					'Trust Proxy',
					status.trustProxy
						? `Enabled (${status.trustProxyHops ?? 1} hop${(status.trustProxyHops ?? 1) === 1 ? '' : 's'})`
						: 'Disabled',
				],
				['Custom Notebook Domains', String(status.customDomainCount ?? 0)],
				['Max Body Size', formatBytes(status.maxBodyBytes)],
				['Web Push (VAPID)', status.vapidConfigured ? `Configured (${status.vapidSubject})` : 'Not initialized'],
			]),
		]);

		const ssePct = status.sse.maxTotal > 0
			? Math.min(100, Math.round((status.sse.totalConnections / status.sse.maxTotal) * 100))
			: 0;
		const sseProgress = el('progress', {
			className: 'meter-bar',
			value: String(status.sse.totalConnections),
			max: String(status.sse.maxTotal),
			'aria-label': `SSE connections ${status.sse.totalConnections} of ${status.sse.maxTotal}`,
		});
		const sseCard = el('section', { className: 'card' }, [
			el('h2', {}, ['Real-Time SSE Broker']),
			el('div', { className: 'meter-wrap' }, [
				el('div', { className: 'meter-header' }, [
					el('span', {}, [`${status.sse.totalConnections} / ${status.sse.maxTotal} connections`]),
					el('span', { className: 'muted' }, [`${ssePct}%`]),
				]),
				sseProgress,
			]),
			kvList([
				['Streaming Wikis', String(status.sse.activeWikis)],
				['Per-Wiki Limit', String(status.sse.maxPerWiki)],
				['Heartbeat', `${Math.round(status.sse.heartbeatMs / 1000)}s`],
				['Active Admin Sessions', String(status.activeAdminSessions)],
			]),
		]);

		const dbCard = el('section', { className: 'card' }, [
			el('h2', {}, ['SQLite Storage']),
			kvList([
				['Database', status.db.dbName],
				['Schema Version', `v${status.db.schemaVersion}`],
				['DB File Size', status.db.dbSizeBytes !== null ? formatBytes(status.db.dbSizeBytes) : '-'],
				['WAL Size', status.db.walSizeBytes !== null ? formatBytes(status.db.walSizeBytes) : 'None'],
				['Pages / Size', `${status.db.pageCount.toLocaleString()} x ${formatBytes(status.db.pageSize)}`],
				['Freelist Pages', String(status.db.freelistCount)],
				[
					'Tombstone Horizon',
					status.db.tombstoneHorizon > 0 ? formatDate(status.db.tombstoneHorizon) : 'None pruned yet',
				],
			]),
		]);

		grid.replaceChildren(runtimeCard, sseCard, dbCard);
		this.#renderProxyDiagnostics(status);
	}

	#renderProxyDiagnostics(status: AdminServerStatus): void {
		const card = document.getElementById('server-proxy-card');
		if (!card) return;
		const diag = status.proxyDiagnostics;
		if (!diag) {
			card.hidden = true;
			card.replaceChildren();
			return;
		}
		card.hidden = false;

		const withSource = (val: string, source: string) =>
			el('span', { className: 'proxy-val-row' }, [
				el('code', { className: 'mono' }, [val || '-']),
				el('span', { className: 'badge badge-neutral' }, [source]),
			]);

		const resolvedList = kvList([
			['Effective Origin', el('code', { className: 'mono' }, [diag.effectiveOrigin || '-'])],
			['Effective Host', withSource(diag.effectiveHost, diag.sources.host)],
			['Effective Protocol', withSource(diag.effectiveProto, diag.sources.proto)],
			['Effective Client IP', withSource(diag.effectiveClientIp, diag.sources.clientIp)],
			['Effective Base Path', withSource(diag.effectiveBasepath || '/', diag.sources.prefix)],
		]);

		const observedHeaderRows: Array<[string, string | Node]> = [
			['Host', el('code', { className: 'mono break-all' }, [diag.rawHeaders.host ?? '(not sent)'])],
			[
				'X-Forwarded-Host',
				el('code', { className: 'mono break-all' }, [diag.rawHeaders.xForwardedHost ?? '(not sent)']),
			],
			[
				'X-Forwarded-Proto',
				el('code', { className: 'mono break-all' }, [diag.rawHeaders.xForwardedProto ?? '(not sent)']),
			],
			[
				'X-Forwarded-For',
				el('code', { className: 'mono break-all' }, [diag.rawHeaders.xForwardedFor ?? '(not sent)']),
			],
			[
				'X-Forwarded-Prefix',
				el('code', { className: 'mono break-all' }, [diag.rawHeaders.xForwardedPrefix ?? '(not sent)']),
			],
			[
				'Forwarded (RFC 7239)',
				el('code', { className: 'mono break-all' }, [diag.rawHeaders.forwarded ?? '(not sent)']),
			],
			[
				'X-Real-IP / CF-Connecting-IP',
				el('code', { className: 'mono break-all' }, [
					[diag.rawHeaders.xRealIp, diag.rawHeaders.cfConnectingIp].filter(Boolean).join(' / ') || '(not sent)',
				]),
			],
		];

		const children: Array<Node | string> = [
			el('h2', { id: 'proxy-diag-heading' }, ['Reverse Proxy Diagnostics']),
			el('p', { className: 'muted' }, [
				'Live headers and effective origin/IP detected by the server for this admin request.',
			]),
		];

		for (const warn of diag.warnings) {
			children.push(el('div', { className: 'callout callout-warn' }, [warn]));
		}

		children.push(
			el('div', { className: 'proxy-diag-grid' }, [
				el('div', {}, [el('h3', {}, ['Resolved Request Context']), resolvedList]),
				el('div', {}, [el('h3', {}, ['Observed Proxy Headers']), kvList(observedHeaderRows)]),
			]),
		);

		card.replaceChildren(...children);
	}
}

import { createHash } from 'node:crypto';

function html(strings: TemplateStringsArray, ...values: unknown[]): string {
	let out = strings[0];
	for (let i = 0; i < values.length; i++) {
		out += String(values[i]) + strings[i + 1];
	}
	return out;
}

const ADMIN_THEME_FOUC_SCRIPT =
	`try{var t=localStorage.getItem('tiddlypwa-admin-theme');if(t==='light'||t==='dark'){var m=document.querySelector('meta[name="color-scheme"]');if(m)m.setAttribute('content',t);}}catch(_e){}`;

const ADMIN_THEME_SCRIPT_HASH = createHash('sha256').update(ADMIN_THEME_FOUC_SCRIPT, 'utf8').digest('base64');

export function buildAdminPageCsp(): string {
	return [
		"default-src 'none'",
		`script-src 'self' 'sha256-${ADMIN_THEME_SCRIPT_HASH}'`,
		"style-src 'self'",
		"img-src 'self' data:",
		"connect-src 'self'",
		"font-src 'self'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join('; ') + ';';
}

export function renderHomePage(defaultVersion = '5.4.1', basepath = ''): string {
	const safeVersion = String(defaultVersion || '5.4.1').replace(/[^0-9A-Za-z._-]/g, '') || '5.4.1';
	const cleanBase = String(basepath || '').trim().replace(/\/+$/, '');
	const safeBase = cleanBase && cleanBase.startsWith('/') ? cleanBase : (cleanBase ? `/${cleanBase}` : '');
	const attrVersion = escapeHtmlAttr(safeVersion);
	const attrBase = escapeHtmlAttr(safeBase);
	return html`
		<!DOCTYPE html>
		<html lang="en">
			<head>
				<meta charset="utf-8">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<meta name="color-scheme" content="light dark">
				<script>${ADMIN_THEME_FOUC_SCRIPT}</script>
				<title>TiddlyPWA Admin Console</title>
				<link rel="stylesheet" href="${attrBase}/admin/app.css">
				<script type="module" src="${attrBase}/admin/app.js"></script>
			</head>
			<body data-default-version="${attrVersion}" data-basepath="${attrBase}">
				<a href="#main-content" class="skip-link visually-hidden">Skip to main content</a>
				<div id="sr-announcer" class="visually-hidden" role="status" aria-live="polite"></div>
				<noscript><p class="noscript-banner">JavaScript is required to use the TiddlyPWA Admin Console.</p></noscript>

				<div id="login-shell" class="login-shell">
					<main class="login-card" aria-labelledby="login-heading">
						<div class="login-brand">
							<div class="brand-mark" aria-hidden="true">
								<svg viewBox="0 0 32 32" width="28" height="28" fill="none">
									<rect width="32" height="32" rx="8" fill="currentColor" opacity="0.14" />
									<path d="M9 11h14M16 11v12" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" />
								</svg>
							</div>
							<div>
								<h1 id="login-heading">TiddlyPWA Admin</h1>
								<p class="muted">Zero-knowledge sync server control panel - v${attrVersion}</p>
							</div>
							<button type="button" class="icon-btn theme-quick-btn" data-theme-toggle aria-label="Toggle color theme"
								title="Toggle color theme">
								<span class="theme-icon-sun" aria-hidden="true">&#9728;</span>
								<span class="theme-icon-moon" aria-hidden="true">&#9790;</span>
							</button>
						</div>

						<p id="statusmsg" class="status-banner" role="status" aria-live="polite"></p>

						<div id="passkeylogin" class="passkey-login-box" hidden>
							<button id="passkeyloginbtn" type="button" class="btn btn-primary btn-block">Sign in with Passkey</button>
							<p class="muted hint-center">Or use your Admin Token below (required on raw IP addresses).</p>
						</div>

						<form id="login" class="login-form">
							<fieldset class="login-fieldset">
								<legend class="visually-hidden">Admin Token Sign-In</legend>
								<div class="field">
									<label for="atoken">Admin token</label>
									<input type="password" id="atoken" autocomplete="current-password" required autofocus
										placeholder="Enter server admin token">
								</div>
								<button type="submit" class="btn btn-primary btn-block">Sign in</button>
							</fieldset>
						</form>
					</main>
				</div>

				<div id="loggedin" class="app-shell" hidden>
					<header class="topbar">
						<div class="topbar-inner">
							<div class="topbar-brand">
								<span class="brand-mark brand-mark-sm" aria-hidden="true">
									<svg viewBox="0 0 32 32" width="20" height="20" fill="none">
										<rect width="32" height="32" rx="8" fill="currentColor" opacity="0.14" />
										<path d="M9 11h14M16 11v12" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" />
									</svg>
								</span>
								<span class="brand-title">TiddlyPWA</span>
								<span class="badge badge-neutral">v${attrVersion}</span>
							</div>

							<nav class="primary-nav" aria-label="Primary">
								<button type="button" class="nav-btn" data-nav="wikis" aria-current="page">Wikis</button>
								<button type="button" class="nav-btn" data-nav="templates">Templates</button>
								<button type="button" class="nav-btn" data-nav="security">Security &amp; Passkeys</button>
								<button type="button" class="nav-btn" data-nav="server">Server &amp; Maintenance</button>
							</nav>

							<div class="topbar-actions">
								<span id="sessionbadge" class="session-pill"></span>
								<button id="refresh" type="button" class="btn btn-ghost btn-sm" aria-label="Refresh data">Refresh</button>
								<button type="button" class="icon-btn theme-quick-btn" data-theme-toggle aria-label="Toggle color theme"
									title="Toggle color theme">
									<span class="theme-icon-sun" aria-hidden="true">&#9728;</span>
									<span class="theme-icon-moon" aria-hidden="true">&#9790;</span>
								</button>
								<button id="logout" type="button" class="btn btn-secondary btn-sm">Sign out</button>
							</div>
						</div>
					</header>

					<main id="main-content" tabindex="-1" class="main-content">
						<section id="view-wikis" class="view-section" aria-labelledby="main-heading">
							<div class="view-header">
								<div>
									<h1 id="main-heading" tabindex="-1">Wikis</h1>
									<p class="muted">Manage encrypted notebooks, paired devices, and one-time enrollment links.</p>
								</div>
								<div class="view-header-actions">
									<button id="create" type="button" class="btn btn-primary">New Wiki</button>
								</div>
							</div>

							<div id="kpi-strip" class="kpi-grid" aria-label="Fleet summary"></div>

							<div class="toolbar-row">
								<search class="search-box">
									<label for="wiki-search" class="visually-hidden">Filter wikis by note or token</label>
									<input id="wiki-search" type="search" placeholder="Filter by note or token prefix..." autocomplete="off">
								</search>
								<div id="wiki-filter-pills" class="filter-pills" role="group" aria-label="Status filter">
									<button type="button" class="pill-btn" data-filter="all" aria-pressed="true">All</button>
									<button type="button" class="pill-btn" data-filter="online" aria-pressed="false">Online</button>
									<button type="button" class="pill-btn" data-filter="reauth" aria-pressed="false">Reauth needed</button>
									<button type="button" class="pill-btn" data-filter="fresh" aria-pressed="false">Fresh</button>
									<button type="button" class="pill-btn" data-filter="errors" aria-pressed="false">Watcher errors</button>
								</div>
							</div>

							<div class="card table-card">
								<div id="wiki-sort-status" class="visually-hidden" role="status" aria-live="polite"></div>
								<div tabindex="0" role="region" aria-labelledby="wiki-table-caption" class="table-wrapper">
									<table id="wiki-table" class="data-table">
										<caption id="wiki-table-caption" class="visually-hidden">Managed TiddlyPWA wikis</caption>
										<thead>
											<tr>
												<th scope="col" data-type="string" data-col="note">
													<button type="button" class="sort-btn" commandfor="wiki-table" command="--sort"
														aria-description="Sortable">Wiki</button>
												</th>
												<th scope="col" data-col="token">Token</th>
												<th scope="col" data-type="number" data-col="devices">
													<button type="button" class="sort-btn" commandfor="wiki-table" command="--sort"
														aria-description="Sortable">Devices</button>
												</th>
												<th scope="col" data-type="number" data-col="tiddlers">
													<button type="button" class="sort-btn" commandfor="wiki-table" command="--sort"
														aria-description="Sortable">Content</button>
												</th>
												<th scope="col" data-type="number" data-col="activity" aria-sort="descending">
													<button type="button" class="sort-btn" commandfor="wiki-table" command="--sort"
														aria-description="Sortable">Last Activity</button>
												</th>
												<th scope="col" data-col="actions">Actions</th>
											</tr>
										</thead>
										<tbody id="wikirows"></tbody>
									</table>
								</div>
								<div id="wikis-empty" class="empty-state" hidden>
									<p>No wikis match the current filter.</p>
								</div>
							</div>
						</section>

						<section id="view-templates" class="view-section" aria-labelledby="templates-heading" hidden>
							<div class="view-header">
								<div>
									<h1 id="templates-heading" tabindex="-1">Wiki Templates</h1>
									<p
										class="muted">Manage base TiddlyWiki files used to initialize new wikis. New instances start with standard empty TiddlyWiki 5.</p>
								</div>
								<div class="view-header-actions">
									<button id="templates-upload-btn" type="button" class="btn btn-primary">Upload Template</button>
								</div>
							</div>

							<div id="template-default-banner" class="card template-default-banner"></div>

							<div class="card table-card">
								<div tabindex="0" role="region" aria-labelledby="templates-table-caption" class="table-wrapper">
									<table id="templates-table" class="data-table">
										<caption id="templates-table-caption"
											class="visually-hidden">Available base TiddlyWiki templates</caption>
										<thead>
											<tr>
												<th scope="col">Template</th>
												<th scope="col">Contents</th>
												<th scope="col">Size</th>
												<th scope="col">Updated</th>
												<th scope="col">Actions</th>
											</tr>
										</thead>
										<tbody id="templaterows"></tbody>
									</table>
								</div>
							</div>
						</section>

						<section id="view-security" class="view-section" aria-labelledby="security-heading" hidden>
							<div class="view-header">
								<div>
									<h1 id="security-heading" tabindex="-1">Security &amp; Passkeys</h1>
									<p class="muted">Manage passwordless WebAuthn admin credentials, active sessions, and sync endpoint.</p>
								</div>
							</div>

							<div class="card-grid-2">
								<section class="card" aria-labelledby="session-card-heading">
									<h2 id="session-card-heading">Active Sessions</h2>
									<p id="session-detail-text" class="muted"></p>
									<div class="card-actions">
										<button id="revoke-all-sessions" type="button"
											class="btn btn-secondary">Revoke All Passkey Sessions</button>
									</div>
								</section>

								<section class="card" aria-labelledby="endpoint-card-heading">
									<h2 id="endpoint-card-heading">Sync Endpoint</h2>
									<p class="muted">Paste this endpoint into TiddlyPWA sync settings if configuring a wiki manually.</p>
									<div class="code-copy-row">
										<code id="endpoint"></code>
										<button id="copy-endpoint-btn" type="button" class="btn btn-secondary btn-sm">Copy</button>
									</div>
								</section>
							</div>

							<section class="card" aria-labelledby="passkeys-heading">
								<div class="card-header-row">
									<div>
										<h2 id="passkeys-heading">Admin Passkeys</h2>
										<p
											class="muted">Passkeys issue a 30-minute idle in-memory Bearer session (no cookies). Your Admin Token always remains valid as a recovery fallback.</p>
									</div>
								</div>
								<p class="callout callout-warn" id="passkeyipnote" hidden></p>

								<div tabindex="0" role="region" aria-labelledby="passkeys-heading" class="table-wrapper">
									<table class="data-table">
										<caption class="visually-hidden">Registered admin passkeys</caption>
										<thead>
											<tr>
												<th scope="col">Label</th>
												<th scope="col">Transports</th>
												<th scope="col">Sign Count</th>
												<th scope="col">Created</th>
												<th scope="col">Last Used</th>
												<th scope="col">Actions</th>
											</tr>
										</thead>
										<tbody id="passkeyrows"></tbody>
									</table>
								</div>

								<form id="passkeyform" class="inline-form">
									<label for="passkeylabel">New passkey label</label>
									<input id="passkeylabel" type="text" autocomplete="off" maxlength="80"
										placeholder="e.g. MacBook Touch ID">
									<button id="registerpasskey" type="submit" class="btn btn-primary">Register Passkey</button>
								</form>
							</section>

							<section class="card" aria-labelledby="prefs-heading">
								<h2 id="prefs-heading">Appearance</h2>
								<p class="muted">Choose how the admin console adapts to your operating system color scheme.</p>
								<div class="segmented-control" role="group" aria-label="Color theme preference" id="theme-segmented">
									<button type="button" class="seg-btn" data-theme-value="system" aria-pressed="true">System</button>
									<button type="button" class="seg-btn" data-theme-value="light" aria-pressed="false">Light</button>
									<button type="button" class="seg-btn" data-theme-value="dark" aria-pressed="false">Dark</button>
								</div>
							</section>
						</section>

						<section id="view-server" class="view-section" aria-labelledby="server-heading" hidden>
							<div class="view-header">
								<div>
									<h1 id="server-heading" tabindex="-1">Server &amp; Maintenance</h1>
									<p class="muted">Live runtime telemetry, SQLite health checks, garbage collection, and online backups.</p>
								</div>
								<div class="view-header-actions">
									<button id="server-refresh-btn" type="button" class="btn btn-secondary">Refresh Telemetry</button>
								</div>
							</div>

							<div id="server-telemetry-grid" class="card-grid-3"></div>

							<section id="server-proxy-card" class="card" aria-labelledby="proxy-diag-heading" hidden></section>

							<section class="card" aria-labelledby="ops-heading">
								<h2 id="ops-heading">Online SQLite Operations</h2>
								<p
									class="muted">Safe to run while wikis are actively syncing. Backups use the SQLite Online Backup API and produce a clean self-contained single-file database.</p>
								<div class="ops-grid">
									<div class="ops-item">
										<h3>Online Database Backup</h3>
										<p class="muted">Download a consistent snapshot of all encrypted wikis with SHA-256 verification.</p>
										<button id="op-backup-btn" type="button" class="btn btn-primary">Download Backup (.db)</button>
									</div>
									<div class="ops-item">
										<h3>Integrity &amp; Foreign Keys</h3>
										<p class="muted">Run <code>PRAGMA integrity_check</code> and <code>PRAGMA foreign_key_check</code>.</p>
										<button id="op-verify-btn" type="button" class="btn btn-secondary">Run Verify</button>
									</div>
									<div class="ops-item">
										<h3>Daily Maintenance</h3>
										<p
											class="muted">Strip expired trash payloads (&gt;30d), prune old tombstones (&gt;90d), expired shares, and stale pairing sessions.</p>
										<button id="op-maint-btn" type="button" class="btn btn-secondary">Run Maintenance</button>
									</div>
									<div class="ops-item">
										<h3>Garbage Collect &amp; Vacuum</h3>
										<p
											class="muted">Scan for orphaned child rows or reclaim SQLite freelist space with <code>VACUUM</code>.</p>
										<div class="btn-row">
											<button id="op-gc-dry-btn" type="button" class="btn btn-secondary">Preview GC</button>
											<button id="op-gc-vacuum-btn" type="button" class="btn btn-secondary">Run GC + Vacuum</button>
										</div>
									</div>
								</div>
								<div id="ops-output" class="ops-output" role="region" aria-label="Operation result" hidden></div>
							</section>
						</section>
					</main>

					<footer class="app-footer">
					<a href="https://github.com/mblackman/tiddlypwa" target="_blank" rel="noopener noreferrer">TiddlyPWA</a> sync server - maintained by <a href="https://github.com/mblackman" target="_blank" rel="noopener noreferrer">Matt Blackman</a> (originally by <a href="https://val.packett.cool/" target="_blank" rel="noopener noreferrer">Val Packett</a>)
				</footer>
				</div>

				<dialog id="create-dialog" class="modal-dialog" closedby="any" aria-labelledby="create-dialog-title">
					<div class="modal-header">
						<h1 id="create-dialog-title">Create New Wiki</h1>
						<button type="button" class="icon-btn" data-dialog-close aria-label="Close dialog">&times;</button>
					</div>
					<form id="createform" class="modal-body">
						<p class="status-banner modal-status" role="status" aria-live="polite" hidden></p>
						<div class="field">
							<label for="newnote">Wiki note (optional)</label>
							<span id="newnote-hint" class="field-hint">A human-readable label visible only in this admin panel.</span>
							<input id="newnote" name="note" type="text" autocomplete="off" maxlength="1024"
								aria-describedby="newnote-hint"
								placeholder="e.g. Personal Notes" autofocus>
						</div>
						<div class="field">
							<label for="newdomain">Custom domain (optional)</label>
							<span id="newdomain-hint"
								class="field-hint">Serve this notebook at root scope on its own reverse-proxied hostname (e.g. notes.example.com).</span>
							<input id="newdomain" name="customDomain" type="text" autocomplete="off" maxlength="255"
								aria-describedby="newdomain-hint"
								placeholder="e.g. notes.example.com">
						</div>
						<div class="field">
							<label for="create-template">Base template</label>
							<select id="create-template" name="templateId" aria-describedby="create-template-hint"></select>
							<span id="create-template-hint"
								class="field-hint">Choose which starter tiddlers and plugins this new wiki begins with.</span>
						</div>
						<label class="checkbox-row">
							<input id="create-open-tab" type="checkbox" checked>
							<span>Open new wiki in a browser tab after creation</span>
						</label>
						<div class="modal-footer">
							<button id="createcancel" type="button" class="btn btn-secondary" data-dialog-close>Cancel</button>
							<button type="submit" class="btn btn-primary">Create Wiki</button>
						</div>
					</form>
				</dialog>

				<dialog id="template-upload-dialog" class="modal-dialog" closedby="any" aria-labelledby="template-upload-title">
					<div class="modal-header">
						<h1 id="template-upload-title">Upload Base TiddlyWiki Template</h1>
						<button type="button" class="icon-btn" data-dialog-close aria-label="Close dialog">&times;</button>
					</div>
					<form id="template-upload-form" class="modal-body">
						<p id="template-upload-status" class="status-banner modal-status" role="status" aria-live="polite" hidden></p>
						<input id="template-upload-id" type="hidden" name="templateId" value="">
						<div class="field">
							<label
								for="template-upload-file">Base TiddlyWiki file (.html or .json) <span aria-hidden="true">*</span></label>
							<span id="template-upload-file-hint"
								class="field-hint">Upload an unencrypted single-file TiddlyWiki 5 HTML or exported JSON bundle. Core and TiddlyPWA runtime plugins are stripped automatically so wikis stay upgradeable.</span>
							<input id="template-upload-file" name="file" type="file" accept=".html,.htm,.json,text/html,application/json"
								aria-describedby="template-upload-file-hint" required>
						</div>
						<div class="field">
							<label for="template-upload-name">Template name <span aria-hidden="true">*</span></label>
							<input id="template-upload-name" name="name" type="text" autocomplete="off" maxlength="120" required
								placeholder="e.g. Personal Starter">
						</div>
						<div class="field">
							<label for="template-upload-desc">Description (optional)</label>
							<input id="template-upload-desc" name="description" type="text" autocomplete="off" maxlength="512"
								placeholder="Short note about the plugins or theme included">
						</div>
						<label class="checkbox-row">
							<input id="template-upload-default" name="setDefault" type="checkbox">
							<span>Set as default template for newly created wikis</span>
						</label>
						<div class="modal-footer">
							<button type="button" class="btn btn-secondary" data-dialog-close>Cancel</button>
							<button id="template-upload-submit" type="submit" class="btn btn-primary">Save Template</button>
						</div>
					</form>
				</dialog>

				<dialog id="template-inspect-dialog" class="modal-dialog modal-wide" closedby="any"
					aria-labelledby="template-inspect-title">
					<div class="modal-header">
						<h1 id="template-inspect-title">Template Details</h1>
						<button type="button" class="icon-btn" data-dialog-close aria-label="Close dialog">&times;</button>
					</div>
					<div id="template-inspect-body" class="modal-body"></div>
					<div class="modal-footer template-inspect-footer">
						<button type="button" class="btn btn-secondary" data-dialog-close>Done</button>
					</div>
				</dialog>

				<dialog id="ticketbox" class="modal-dialog modal-wide" closedby="any" aria-labelledby="ticketboxtitle">
					<div class="modal-header">
						<h1 id="ticketboxtitle">One-time Re-enrollment Ticket</h1>
						<button id="ticketdismissbtn" type="button" class="icon-btn" data-dialog-close
							aria-label="Close dialog">&times;</button>
					</div>
					<div class="modal-body">
						<p id="ticketboxmeta" class="muted"></p>
						<div class="ticket-layout">
							<div id="ticket-qr-wrap" class="qr-panel" aria-label="Scannable pairing QR code"></div>
							<div class="ticket-fields">
								<div class="field">
									<span class="field-label">Single-use Ticket</span>
									<div class="code-copy-row">
										<code id="ticketboxcode"></code>
										<button id="ticketcopybtn" type="button" class="btn btn-secondary btn-sm">Copy Ticket</button>
									</div>
									<span id="ticketcopystatus" class="muted" role="status"></span>
								</div>
								<div class="field">
									<span class="field-label">Pairing Launch URL</span>
									<div class="code-copy-row">
										<code id="ticketboxurl"></code>
										<button id="ticketlinkcopybtn" type="button" class="btn btn-secondary btn-sm">Copy Link</button>
									</div>
									<span id="ticketlinkcopystatus" class="muted" role="status"></span>
								</div>
								<div class="btn-row">
									<a id="ticketopenlink" class="btn btn-primary btn-sm" target="_blank"
										rel="noopener noreferrer">Open Pairing Link</a>
								</div>
							</div>
						</div>
						<div class="modal-footer">
							<button type="button" class="btn btn-secondary" data-dialog-close>Done</button>
						</div>
					</div>
				</dialog>

				<dialog id="confirm-dialog" class="modal-dialog" aria-labelledby="confirm-dialog-title">
					<div class="modal-header">
						<h1 id="confirm-dialog-title">Confirm Action</h1>
						<button type="button" class="icon-btn" data-dialog-close aria-label="Close dialog">&times;</button>
					</div>
					<form method="dialog" class="modal-body" id="confirm-dialog-form">
						<p id="confirm-dialog-msg"></p>
						<label id="confirm-checkbox-wrap" class="checkbox-row" hidden>
							<input id="confirm-checkbox" type="checkbox">
							<span id="confirm-checkbox-label"></span>
						</label>
						<div class="modal-footer">
							<button type="submit" value="cancel" class="btn btn-secondary" autofocus>Cancel</button>
							<button id="confirm-submit-btn" type="submit" value="confirm" class="btn btn-danger">Confirm</button>
						</div>
					</form>
				</dialog>

				<dialog id="inspector-dialog" class="drawer-dialog" closedby="any" aria-labelledby="inspector-title">
					<div class="drawer-header">
						<div class="drawer-title-group">
							<h1 id="inspector-title">Wiki Inspector</h1>
							<div id="inspector-badges" class="badge-row"></div>
						</div>
						<button type="button" class="icon-btn" data-dialog-close aria-label="Close inspector">&times;</button>
					</div>
					<div id="inspector-quickbar" class="drawer-quickbar"></div>
					<p id="inspector-status" class="status-banner modal-status drawer-status" role="status" aria-live="polite"
						hidden></p>
					<div id="inspector-tabs" class="tabs-shell">
						<div class="tablist" role="tablist" aria-label="Wiki details">
							<button type="button" role="tab" id="tab-overview" aria-selected="true" tabindex="0">Overview</button>
							<button type="button" role="tab" id="tab-devices" aria-selected="false" tabindex="-1">Devices</button>
							<button type="button" role="tab" id="tab-shares" aria-selected="false" tabindex="-1">Shares</button>
							<button type="button" role="tab" id="tab-watchers" aria-selected="false"
								tabindex="-1">Watchers &amp; Push</button>
							<button type="button" role="tab" id="tab-danger" aria-selected="false" tabindex="-1">Danger Zone</button>
						</div>
						<div class="tabpanels">
							<div role="tabpanel" id="panel-overview" aria-labelledby="tab-overview"></div>
							<div role="tabpanel" id="panel-devices" aria-labelledby="tab-devices" hidden="until-found"></div>
							<div role="tabpanel" id="panel-shares" aria-labelledby="tab-shares" hidden="until-found"></div>
							<div role="tabpanel" id="panel-watchers" aria-labelledby="tab-watchers" hidden="until-found"></div>
							<div role="tabpanel" id="panel-danger" aria-labelledby="tab-danger" hidden="until-found"></div>
						</div>
					</div>
				</dialog>

				<div id="toast-region" class="toast-region" popover="manual" role="region" aria-label="Notifications"></div>
			</body>
		</html>
	`;
}

export const homePage = renderHomePage('5.4.1');

export type ShareViewerPageOptions = {
	shareId: string;
	expiresAt?: number | null;
	maxViews?: number | null;
	viewCount?: number | null;
	basePath?: string;
};

function escapeHtmlAttr(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

const SHARE_VIEWER_SCRIPT = `
(function () {
	'use strict';

	const viewerEl = document.getElementById('viewer');
	const statusEl = document.getElementById('status');
	const gateEl = document.getElementById('gate');
	const decryptBtn = document.getElementById('decrypt-btn');
	const contentEl = document.getElementById('content');
	const titleEl = document.getElementById('note-title');
	const metaEl = document.getElementById('note-meta');
	const tagsEl = document.getElementById('note-tags');
	const frameEl = document.getElementById('note-frame');
	const footerEl = document.getElementById('share-meta');

	const shareId = viewerEl ? (viewerEl.getAttribute('data-share-id') || '') : '';
	const apiUrl = viewerEl ? (viewerEl.getAttribute('data-api-url') || '') : '';
	const maxViewsRaw = viewerEl ? viewerEl.getAttribute('data-max-views') : '';
	const maxViews = maxViewsRaw ? Number(maxViewsRaw) : null;
	const expiresAtRaw = viewerEl ? viewerEl.getAttribute('data-expires-at') : '';
	const expiresAt = expiresAtRaw ? Number(expiresAtRaw) : null;

	const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
	const ALLOWED_TAGS = new Set([
		'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
		'p', 'br', 'hr', 'div', 'span', 'blockquote', 'pre', 'code',
		'ul', 'ol', 'li', 'dl', 'dt', 'dd',
		'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
		'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark',
		'sub', 'sup', 'small', 'abbr', 'a', 'img', 'figure', 'figcaption',
		'details', 'summary', 'kbd', 'samp', 'var', 'cite', 'q', 'time',
	]);
	const DROP_SUBTREE_TAGS = new Set([
		'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed',
		'applet', 'form', 'input', 'button', 'select', 'textarea', 'meta',
		'link', 'base', 'title', 'head', 'svg', 'math', 'template', 'noscript',
		'audio', 'video', 'source', 'track', 'canvas', 'portal',
	]);
	const ALLOWED_ATTRS = {
		'*': new Set(['title', 'lang', 'dir']),
		a: new Set(['href', 'title']),
		img: new Set(['src', 'alt', 'title', 'width', 'height']),
		th: new Set(['colspan', 'rowspan', 'scope']),
		td: new Set(['colspan', 'rowspan', 'scope']),
		ol: new Set(['start', 'type']),
		time: new Set(['datetime']),
		details: new Set(['open']),
		abbr: new Set(['title']),
	};
	const SAFE_DATA_IMAGE_RE = /^data:image\\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\\s]+$/i;

	function setStatus(msg, isError) {
		if (!statusEl) return;
		statusEl.textContent = msg || '';
		statusEl.className = isError ? 'status error' : 'status';
		statusEl.hidden = !msg;
	}

	function extractFragmentKey(hashStr) {
		const raw = String(hashStr || '').replace(/^#/, '');
		if (!raw) return null;
		const params = new URLSearchParams(raw);
		const k = params.get('k');
		if (!k || !/^[A-Za-z0-9_-]{40,64}$/.test(k)) return null;
		return k;
	}

	function b64dec(input) {
		const norm = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
		const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
		const bin = atob(padded);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}

	function escapeHtml(text) {
		return String(text || '')
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;');
	}

	function sanitizeUrl(url, isImage) {
		const trimmed = String(url || '').trim();
		if (!trimmed) return null;
		if (isImage) {
			return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
		}
		if (trimmed.startsWith('#')) return trimmed;
		try {
			const parsed = new URL(trimmed, 'https://invalid.local');
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
				return trimmed;
			}
		} catch (_e) {
			return null;
		}
		return null;
	}

	function sanitizeNode(node, outDoc) {
		if (node.nodeType === Node.TEXT_NODE) {
			return outDoc.createTextNode(node.nodeValue || '');
		}
		if (node.nodeType !== Node.ELEMENT_NODE) {
			return null;
		}
		const tag = node.tagName.toLowerCase();
		if (DROP_SUBTREE_TAGS.has(tag)) {
			return null;
		}
		if (!ALLOWED_TAGS.has(tag)) {
			const frag = outDoc.createDocumentFragment();
			for (const child of Array.from(node.childNodes)) {
				const cleanChild = sanitizeNode(child, outDoc);
				if (cleanChild) frag.appendChild(cleanChild);
			}
			return frag;
		}
		const el = outDoc.createElement(tag);
		const globalAllowed = ALLOWED_ATTRS['*'];
		const tagAllowed = ALLOWED_ATTRS[tag] || null;
		for (const attr of Array.from(node.attributes)) {
			const name = attr.name.toLowerCase();
			if (name.startsWith('on')) continue;
			if (!globalAllowed.has(name) && (!tagAllowed || !tagAllowed.has(name))) continue;
			if (tag === 'a' && name === 'href') {
				const safeHref = sanitizeUrl(attr.value, false);
				if (safeHref) el.setAttribute('href', safeHref);
				continue;
			}
			if (tag === 'img' && name === 'src') {
				const safeSrc = sanitizeUrl(attr.value, true);
				if (safeSrc) el.setAttribute('src', safeSrc);
				continue;
			}
			el.setAttribute(name, attr.value);
		}
		if (tag === 'a' && el.hasAttribute('href')) {
			el.setAttribute('target', '_blank');
			el.setAttribute('rel', 'noopener noreferrer');
		}
		for (const child of Array.from(node.childNodes)) {
			const cleanChild = sanitizeNode(child, outDoc);
			if (cleanChild) el.appendChild(cleanChild);
		}
		return el;
	}

	function sanitizeHtml(rawHtml) {
		const parser = new DOMParser();
		const parsed = parser.parseFromString(String(rawHtml || ''), 'text/html');
		const outDoc = document.implementation.createHTMLDocument('');
		const container = outDoc.createElement('div');
		for (const child of Array.from(parsed.body.childNodes)) {
			const clean = sanitizeNode(child, outDoc);
			if (clean) container.appendChild(clean);
		}
		return container.innerHTML;
	}

	async function decodePlaintext(bytes) {
		const dec = new TextDecoder('utf-8');
		if (bytes.byteLength >= 5 && (bytes[0] === 0 || bytes[0] === 2)) {
			const dw = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const flags = dw.getUint8(0);
			const bodyLen = dw.getUint32(1);
			if (5 + bodyLen <= bytes.byteLength) {
				const body = bytes.subarray(5, 5 + bodyLen);
				if (flags & 2) {
					if (typeof DecompressionStream === 'undefined') {
						throw new Error('This browser does not support gzip decompression.');
					}
					const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'));
					const reader = stream.getReader();
					let total = 0;
					let text = '';
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						total += value.byteLength;
						if (total > MAX_DECOMPRESSED_BYTES) {
							throw new Error('Shared note exceeds maximum allowed size.');
						}
						text += dec.decode(value, { stream: true });
					}
					text += dec.decode();
					return text;
				}
				return dec.decode(body);
			}
		}
		return dec.decode(bytes);
	}

	function buildSandboxSrcdoc(bodyHtml) {
		return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
			'<meta name="color-scheme" content="light dark">' +
			'<meta name="referrer" content="no-referrer">' +
			'<style>' +
			':root{color-scheme:light dark;}' +
			'body{margin:0;padding:1.5rem 1.75rem;font-family:system-ui,-apple-system,BlinkMacSystemFont,sans-serif;font-size:16px;line-height:1.65;word-wrap:break-word;color:#1f2328;background:#ffffff;}' +
			'h1,h2,h3,h4{margin:1.25em 0 0.5em;line-height:1.3;color:inherit;}' +
			'h1:first-child,h2:first-child,h3:first-child,p:first-child{margin-top:0;}' +
			'p,ul,ol{margin:0.75em 0;}li{margin:0.3em 0;}' +
			'a{color:#0969da;text-decoration:underline;}img{max-width:100%;height:auto;border-radius:6px;}' +
			'pre{padding:0.85rem 1rem;overflow:auto;border-radius:6px;background:#f6f8fa;border:1px solid #d0d7de;color:#1f2328;}' +
			'code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.9em;padding:0.15em 0.35em;border-radius:4px;background:#f0f3f6;color:#1f2328;}' +
			'pre code{padding:0;background:transparent;border:none;color:inherit;}' +
			'blockquote{margin:1rem 0;padding:0.35rem 1rem;border-left:3px solid #d0d7de;color:#57606a;}' +
			'table{border-collapse:collapse;width:100%;margin:1rem 0;}th,td{border:1px solid #d0d7de;padding:0.45rem 0.65rem;text-align:left;}' +
			'@media(prefers-color-scheme:dark){' +
			'body{color:#e6edf3;background:#161b22;}' +
			'a{color:#58a6ff;}' +
			'pre{background:#0d1117;border-color:#30363d;color:#e6edf3;}' +
			'code{background:#21262d;color:#e6edf3;}' +
			'pre code{background:transparent;}' +
			'blockquote{border-color:#30363d;color:#9da7b3;}' +
			'th,td{border-color:#30363d;}' +
			'}' +
			'</style></head><body>' + bodyHtml + '</body></html>';
	}

	// Step 1: Extract #k= key and scrub URL fragment BEFORE any network fetch.
	const keyB64Url = extractFragmentKey(location.hash);
	try {
		if (location.hash) {
			history.replaceState(null, '', location.pathname + location.search);
		}
	} catch (_e) {
		// Ignore replaceState failures in restricted environments.
	}

	if (footerEl && expiresAt && Number.isFinite(expiresAt)) {
		const expText = new Date(expiresAt).toLocaleString();
		footerEl.textContent = maxViews === 1
			? 'One-time link - expires ' + expText
			: 'End-to-end encrypted read-only note - expires ' + expText;
	}

	if (!keyB64Url) {
		setStatus('Missing or invalid decryption key in link fragment.', true);
		if (gateEl) gateEl.hidden = true;
		return;
	}

	let keyBytes;
	try {
		keyBytes = b64dec(keyB64Url);
	} catch (_e) {
		setStatus('Malformed decryption key in link fragment.', true);
		if (gateEl) gateEl.hidden = true;
		return;
	}
	if (keyBytes.byteLength !== 32) {
		setStatus('Invalid decryption key length.', true);
		if (gateEl) gateEl.hidden = true;
		return;
	}

	if (!globalThis.crypto || !globalThis.crypto.subtle) {
		setStatus('WebCrypto is unavailable. Please open this link over HTTPS.', true);
		if (gateEl) gateEl.hidden = true;
		return;
	}

	let started = false;
	async function fetchAndDecrypt() {
		if (started) return;
		started = true;
		if (decryptBtn) decryptBtn.disabled = true;
		setStatus('Fetching and decrypting note...', false);
		try {
			const resp = await fetch(apiUrl, {
				method: 'POST',
				credentials: 'omit',
				cache: 'no-store',
				referrerPolicy: 'no-referrer',
			});
			if (resp.status === 404) {
				setStatus('This shared note is no longer available (expired, revoked, or already viewed).', true);
				if (gateEl) gateEl.hidden = true;
				return;
			}
			if (resp.status === 429) {
				started = false;
				if (decryptBtn) decryptBtn.disabled = false;
				setStatus('Too many requests. Please wait a moment and try again.', true);
				return;
			}
			if (!resp.ok) {
				setStatus('Failed to load encrypted note (HTTP ' + resp.status + ').', true);
				return;
			}
			const payload = await resp.json();
			if (!payload || payload.shareId !== shareId || typeof payload.iv !== 'string' || typeof payload.ct !== 'string') {
				setStatus('Malformed encrypted share payload.', true);
				return;
			}
			const iv = b64dec(payload.iv);
			const ct = b64dec(payload.ct);
			const cryptoKey = await crypto.subtle.importKey(
				'raw',
				keyBytes,
				{ name: 'AES-GCM' },
				false,
				['decrypt'],
			);
			const aad = new TextEncoder().encode('tiddlypwa:share:v1:' + shareId);
			const plainBuf = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv, additionalData: aad },
				cryptoKey,
				ct,
			);
			const plainStr = await decodePlaintext(new Uint8Array(plainBuf));
			const snapshot = JSON.parse(plainStr);
			if (!snapshot || typeof snapshot !== 'object') {
				setStatus('Invalid decrypted note structure.', true);
				return;
			}

			if (titleEl) {
				titleEl.textContent = typeof snapshot.title === 'string' && snapshot.title ? snapshot.title : 'Untitled Note';
			}
			if (metaEl) {
				const metaParts = [];
				if (typeof snapshot.modified === 'string' && snapshot.modified) {
					metaParts.push('Modified: ' + snapshot.modified);
				}
				if (typeof payload.remainingViews === 'number') {
					metaParts.push(
						payload.remainingViews === 0
							? 'One-time copy destroyed on server'
							: 'Remaining views: ' + payload.remainingViews,
					);
				}
				metaEl.textContent = metaParts.join(' | ');
			}
			if (tagsEl) {
				tagsEl.replaceChildren();
				if (Array.isArray(snapshot.tags) && snapshot.tags.length > 0) {
					for (const tag of snapshot.tags) {
						if (typeof tag !== 'string' || !tag) continue;
						const pill = document.createElement('span');
						pill.className = 'tag';
						pill.textContent = tag;
						tagsEl.appendChild(pill);
					}
					tagsEl.hidden = false;
				} else {
					tagsEl.hidden = true;
				}
			}

			const renderedHtml = typeof snapshot.html === 'string' && snapshot.html.trim().length > 0
				? sanitizeHtml(snapshot.html)
				: '<pre>' + escapeHtml(typeof snapshot.text === 'string' ? snapshot.text : '') + '</pre>';

			if (frameEl) {
				frameEl.setAttribute('sandbox', '');
				frameEl.setAttribute('referrerpolicy', 'no-referrer');
				frameEl.srcdoc = buildSandboxSrcdoc(renderedHtml);
			}
			if (gateEl) gateEl.hidden = true;
			if (contentEl) contentEl.hidden = false;
			setStatus('', false);
		} catch (_err) {
			setStatus('Unable to decrypt note. The link key may be incorrect or the payload was tampered with.', true);
		}
	}

	if (maxViews === 1) {
		if (gateEl) gateEl.hidden = false;
		if (decryptBtn) {
			decryptBtn.addEventListener('click', () => {
				fetchAndDecrypt();
			});
		}
	} else {
		if (gateEl) gateEl.hidden = true;
		fetchAndDecrypt();
	}
})();
`;

export const SHARE_VIEWER_SCRIPT_SHA256 = createHash('sha256')
	.update(SHARE_VIEWER_SCRIPT, 'utf8')
	.digest('base64');

export function buildShareViewerCsp(scriptSha256 = SHARE_VIEWER_SCRIPT_SHA256): string {
	return [
		"default-src 'none'",
		`script-src 'sha256-${scriptSha256}'`,
		"style-src 'unsafe-inline'",
		'img-src data: blob:',
		"frame-src 'self'",
		"connect-src 'self'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join('; ') + ';';
}

export function renderShareViewerPage(options: ShareViewerPageOptions): string {
	const safeShareId = String(options.shareId || '').replace(/[^A-Za-z0-9_-]/g, '');
	const normalizedBase = options.basePath ? options.basePath.replace(/\/+$/, '') : '';
	const apiUrl = `${normalizedBase}/api/shares/${encodeURIComponent(safeShareId)}`;
	const maxViewsAttr = typeof options.maxViews === 'number' && Number.isFinite(options.maxViews)
		? String(options.maxViews)
		: '';
	const expiresAtAttr = typeof options.expiresAt === 'number' && Number.isFinite(options.expiresAt)
		? String(options.expiresAt)
		: '';
	const isBurnAfterRead = options.maxViews === 1;

	return html`
		<!doctype html>
		<html lang="en">
			<head>
				<meta charset="utf-8">
				<meta name="viewport" content="width=device-width, initial-scale=1">
				<meta name="color-scheme" content="light dark">
				<meta name="referrer" content="no-referrer">
				<meta name="robots" content="noindex, nofollow">
				<link rel="icon" href="data:,">
				<title>Shared Encrypted Note - TiddlyPWA</title>
				<style>
					* { box-sizing: border-box; }
					:root { color-scheme: light dark; }
					body {
						margin: 0;
						padding: 1.5rem 1rem 3rem;
						font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
						background: #f6f8fa;
						color: #1f2328;
						line-height: 1.5;
					}
					main { max-width: 900px; margin: 0 auto; }
					.card {
						background: #ffffff;
						color: #1f2328;
						border: 1px solid #d0d7de;
						border-radius: 10px;
						padding: 1.25rem;
						box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
					}
					h1 { margin: 0 0 0.5rem; font-size: 1.4rem; word-break: break-word; }
					.meta { font-size: 0.875rem; color: #57606a; margin-bottom: 0.75rem; }
					.tags { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 1rem; }
					.tag {
						font-size: 0.8rem;
						padding: 0.15rem 0.55rem;
						border-radius: 999px;
						background: #eef2f6;
						color: #1f2328;
						border: 1px solid #d0d7de;
					}
					.status {
						padding: 0.85rem 1rem;
						border-radius: 8px;
						margin-bottom: 1rem;
						background: rgba(9, 105, 218, 0.1);
					}
					.status.error {
						background: rgba(207, 34, 46, 0.12);
						color: #cf222e;
					}
					.gate { text-align: center; padding: 1.5rem 1rem; }
					.gate button {
						margin-top: 0.75rem;
						padding: 0.65rem 1.25rem;
						font-size: 1rem;
						font-weight: 600;
						border-radius: 8px;
						border: none;
						background: #1f883d;
						color: #ffffff;
						cursor: pointer;
					}
					.gate button:disabled { opacity: 0.6; cursor: not-allowed; }
					iframe#note-frame {
						width: 100%;
						min-height: 60vh;
						border: 1px solid #d0d7de;
						border-radius: 8px;
						background: #ffffff;
					}
					footer {
						margin-top: 1.25rem;
						text-align: center;
						font-size: 0.8rem;
						color: #57606a;
					}
					@media (prefers-color-scheme: dark) {
						body { background: #0d1117; color: #e6edf3; }
						.card { background: #161b22; color: #e6edf3; border-color: #30363d; }
						.meta, footer { color: #8b949e; }
						.tag { background: #21262d; color: #c9d1d9; border-color: #30363d; }
						.status.error { color: #ff7b72; }
						iframe#note-frame { border-color: #30363d; background: #161b22; }
					}
				</style>
			</head>
			<body>
				<main id="viewer" data-share-id="${escapeHtmlAttr(safeShareId)}" data-api-url="${escapeHtmlAttr(
					apiUrl,
				)}" data-max-views="${escapeHtmlAttr(maxViewsAttr)}"
					data-expires-at="${escapeHtmlAttr(expiresAtAttr)}">
					<noscript><p class="status error">JavaScript is required to decrypt this end-to-end encrypted note locally in your browser.</p></noscript>
					<div id="status" class="status" role="status" aria-live="polite" hidden></div>
					<section id="gate" class="card gate" ${isBurnAfterRead ? '' : ' hidden'}>
						<h1>One-Time Encrypted Note</h1>
						<p>This shared note can only be decrypted once. Clicking the button below will fetch the ciphertext and permanently delete it from the server.</p>
						<button id="decrypt-btn" type="button">Decrypt &amp; View (One-Time Link)</button>
					</section>
					<article id="content" class="card" hidden>
						<h1 id="note-title"></h1>
						<div id="note-meta" class="meta"></div>
						<div id="note-tags" class="tags" hidden></div>
						<iframe id="note-frame" sandbox="" referrerpolicy="no-referrer" title="Shared Note Content"></iframe>
					</article>
					<footer id="share-meta">End-to-end encrypted read-only note (TiddlyPWA)</footer>
				</main>
				<script>${SHARE_VIEWER_SCRIPT}</script>
			</body>
		</html>
	`;
}

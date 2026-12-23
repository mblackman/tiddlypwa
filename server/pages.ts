import { createHash } from 'node:crypto';

function html(strings: TemplateStringsArray, ...values: unknown[]): string {
	let out = strings[0];
	for (let i = 0; i < values.length; i++) {
		out += String(values[i]) + strings[i + 1];
	}
	return out;
}

export function renderHomePage(defaultVersion = '5.4.1'): string {
	const safeVersion = String(defaultVersion || '5.4.1').replace(/[^0-9A-Za-z._-]/g, '') || '5.4.1';
	return html`
		<!doctype html>
		<html lang=en>
			<head>
				<meta charset=utf-8>
				<meta name="viewport" content="width=device-width, initial-scale=1">
				<meta name="color-scheme" content="light dark">
				<title>TiddlyPWA Sync Server Control Panel</title>
				<style>
					* { box-sizing: border-box; }
					html { background: #252525; color: #fbfbfb; -webkit-text-size-adjust: none; text-size-adjust: none; accent-color: limegreen; }
					body { margin: 2rem auto; padding: 0 1rem; min-width: 300px; max-width: 120ch; line-height: 1.5; word-wrap: break-word; font-family: system-ui, sans-serif; }
					a { color: limegreen; }
					a:hover { color: lime; }
					h1 { font: 1.25rem monospace; text-align: center; color: limegreen; margin-bottom: 2rem; }
					h2 { font-size: 1.15rem; margin: 1rem 0; }
					fieldset { border: none; text-align: center; }
					thead { font-weight: bolder; background: rgba(0,240,0,.1); }
					footer { text-align: center; margin-top: 2rem; }
					table { border-collapse: collapse; margin: 1rem 0; width: 100%; }
					.table-wrap { overflow-x: auto; }
					th, td { padding: 0.25rem 0.6rem; text-align: left; }
					tr:nth-child(even) { background: rgba(255,255,255,.08); }
					#wikirows td:nth-of-type(2), #wikirows td:nth-of-type(3) { font-family: monospace; }
					#createform, #passkeyform { margin: 0.75rem 0; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
					#createform[hidden], #passkeyform[hidden], #passkeylogin[hidden], #ticketbox[hidden] { display: none; }
					#passkeylogin { text-align: center; margin-bottom: 1rem; }
					#passkeylogin button { padding: 0.45rem 1rem; font-weight: 600; cursor: pointer; }
					#statusmsg { min-height: 1.4em; color: #ff8c7a; }
					#statusmsg.ok { color: #8be28b; }
					.toolbar { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 0.5rem 0; }
					.muted { color: #b5b5b5; font-size: 0.9rem; }
					.reauth-badge { display: inline-block; margin-left: 0.4rem; padding: 0.05rem 0.4rem; border-radius: 4px; background: rgba(255, 193, 7, 0.2); color: #ffd966; font-size: 0.78rem; font-weight: 600; }
					#ticketbox { margin: 1rem 0; padding: 0.85rem 1rem; border: 1px solid #ffd966; border-radius: 6px; background: rgba(255, 217, 102, 0.08); }
					#ticketbox h3 { margin: 0 0 0.4rem; font-size: 1rem; color: #ffd966; }
					#ticketbox code { display: inline-block; padding: 0.15rem 0.35rem; background: rgba(0, 0, 0, 0.35); border-radius: 4px; word-break: break-all; }
					#ticketbox .ticket-row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 0.4rem 0; }
				</style>
			</head>
			<body>
				<h1>TiddlyPWA Sync Server Control Panel</h1>
				<noscript>Enable JavaScript!</noscript>
				<p id=statusmsg role=status aria-live=polite></p>
				<div id=passkeylogin hidden>
					<button id=passkeyloginbtn type=button>Sign in with Passkey</button>
					<p class=muted>Or use your Admin Token below (also required when accessing via a raw IP address).</p>
				</div>
				<form id=login>
					<fieldset>
						<label for=atoken>Admin token:</label>
						<input type=password id=atoken autocomplete=current-password required>
						<button>Log in</button>
					</fieldset>
				</form>
				<div id=loggedin hidden>
					<div class=toolbar>
						<span id=sessionbadge class=muted></span>
						<button id=logout type=button>Log out</button>
					</div>
					<h2>Wikis on the server:</h2>
					<div id=ticketbox hidden role=region aria-label="One-time re-enrollment ticket">
						<h3 id=ticketboxtitle>One-time Re-enrollment Ticket</h3>
						<p id=ticketboxmeta class=muted></p>
						<div class=ticket-row>
							<span>Ticket:</span>
							<code id=ticketboxcode></code>
							<button id=ticketcopybtn type=button>Copy Ticket</button>
							<span id=ticketcopystatus class=muted role=status></span>
						</div>
						<div class=ticket-row>
							<span>Launch URL:</span>
							<code id=ticketboxurl></code>
							<button id=ticketlinkcopybtn type=button>Copy Link</button>
							<a id=ticketopenlink target=_blank rel="noopener noreferrer">Open Link</a>
							<span id=ticketlinkcopystatus class=muted role=status></span>
						</div>
						<div class=ticket-row>
							<button id=ticketdismissbtn type=button>Dismiss</button>
						</div>
					</div>
					<div class=table-wrap>
						<table>
							<thead>
								<tr>
									<th scope=col>Note</th>
									<th scope=col>Token</th>
									<th scope=col>Salt</th>
									<th scope=col>Devices</th>
									<th scope=col>Content Size</th>
									<th scope=col>App Files Size</th>
									<th scope=col>Actions</th>
								</tr>
							</thead>
							<tbody id=wikirows></tbody>
						</table>
					</div>
					<button id=refresh type=button>Refresh</button>
					<button id=create type=button>Create new wiki</button>
					<form id=createform hidden>
						<label for=newnote>Wiki note (optional):</label>
						<input id=newnote type=text autocomplete=off placeholder="e.g. Personal Notes">
						<button type=submit>Create Wiki</button>
						<button id=createcancel type=button>Cancel</button>
					</form>
					<h2>Admin Passkeys</h2>
					<p class=muted id=passkeyipnote
						hidden>Passkeys require a hostname (localhost or HTTPS domain). You are accessing via an IP address; use your Admin Token to log in here.</p>
					<p
						class=muted>Passkeys issue a 30-minute in-memory session token (no cookies). Your Admin Token always remains valid as a recovery and raw-IP fallback.</p>
					<div class=table-wrap>
						<table>
							<thead>
								<tr>
									<th scope=col>Label</th>
									<th scope=col>Created</th>
									<th scope=col>Last Used</th>
									<th scope=col>Actions</th>
								</tr>
							</thead>
							<tbody id=passkeyrows></tbody>
						</table>
					</div>
					<form id=passkeyform>
						<label for=passkeylabel>New passkey label:</label>
						<input id=passkeylabel type=text autocomplete=off maxlength=80 placeholder="e.g. MacBook Touch ID">
						<button id=registerpasskey type=submit>Register Passkey</button>
					</form>
					<h2>Endpoint URL</h2>
					<p>This is what should be pasted into the TiddlyPWA sync settings or the app uploader:<br><code id=endpoint></code></p>
				</div>
				<footer>
					<a href=https://github.com/mblackman/tiddlypwa>TiddlyPWA</a> sync server - maintained by <a href=https://github.com/mblackman>Matt Blackman</a> (originally by <a href=https://val.packett.cool/>Val Packett</a>)
				</footer>
				<script>
					const defaultAppLabel = 'v${safeVersion} (default)';
					const knownErrors = {
						EAUTH: 'Wrong token or expired admin session',
						ERATELIMIT: 'Too many failed attempts, please wait and try again',
						EWEBAUTHNIP: 'Passkeys require a hostname (localhost or HTTPS domain), not a raw IP address',
						EWEBAUTHNINSECURE: 'Passkeys require HTTPS (or localhost). Configure TLS or TRUST_PROXY=true behind a reverse proxy.',
						ECHALLENGEEXPIRED: 'Passkey challenge expired, please try again',
						EWEBAUTHNVERIFY: 'Passkey verification failed',
						ENOPASSKEYS: 'No admin passkeys are registered yet',
						ELIMIT: 'Maximum number of admin passkeys reached (32). Remove an older passkey first.',
						EEXIST: 'That passkey is already registered or no longer exists',
					};
					let adminBearerToken = null;
					function setStatus(msg, kind) {
						const el = document.getElementById('statusmsg');
						if (!el) return;
						el.textContent = msg || '';
						el.className = kind === 'ok' ? 'ok' : '';
					}
					function isIpHost() {
						const h = (location.hostname || '').trim();
						return !h || h.includes(':') || /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(h);
					}
					function b64urlToBuf(str) {
						const pad = '='.repeat((4 - (str.length % 4)) % 4);
						const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
						const bin = atob(b64);
						const out = new Uint8Array(bin.length);
						for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
						return out;
					}
					function bufToB64url(buf) {
						const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
						let bin = '';
						for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
						return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
					}
					function formatBytes(bytes) {
						if (!bytes) return '0 B';
						const sizes = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
						const i = parseInt(Math.floor(Math.log(bytes) / Math.log(1024)));
						if (i >= sizes.length) return 'too much';
						return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + sizes[i];
					}
					function formatDate(ts) {
						if (!ts) return '-';
						try { return new Date(ts).toLocaleString(); } catch (_e) { return String(ts); }
					}
					function wikiLaunchUrl(token) {
						return new URL(token.slice(0, token.length / 2) + '/app.html#token=' + token, document.location).toString();
					}
					function hideTicketBox() {
						const box = document.getElementById('ticketbox');
						if (box) box.hidden = true;
						const codeEl = document.getElementById('ticketboxcode');
						if (codeEl) codeEl.textContent = '';
						const urlEl = document.getElementById('ticketboxurl');
						if (urlEl) urlEl.textContent = '';
					}
					function showReenrollmentTicket(token, ticket, expiresAt, heading) {
						const url = wikiLaunchUrl(token) + '&ticket=' + encodeURIComponent(ticket);
						const box = document.getElementById('ticketbox');
						const titleEl = document.getElementById('ticketboxtitle');
						const metaEl = document.getElementById('ticketboxmeta');
						const codeEl = document.getElementById('ticketboxcode');
						const urlEl = document.getElementById('ticketboxurl');
						const copyTicketBtn = document.getElementById('ticketcopybtn');
						const copyTicketStatus = document.getElementById('ticketcopystatus');
						const copyLinkBtn = document.getElementById('ticketlinkcopybtn');
						const copyLinkStatus = document.getElementById('ticketlinkcopystatus');
						const openLink = document.getElementById('ticketopenlink');
						const dismissBtn = document.getElementById('ticketdismissbtn');
						if (titleEl) titleEl.textContent = heading || 'One-time Re-enrollment Ticket';
						if (metaEl) {
							metaEl.textContent = 'Single-use link for wiki ' + token.slice(0, 12) + '... - expires ' + formatDate(expiresAt) + '. Paste or open this link in your new browser to pair and sign in.';
						}
						if (codeEl) codeEl.textContent = ticket;
						if (urlEl) urlEl.textContent = url;
						if (openLink) openLink.href = url;
						if (copyTicketStatus) copyTicketStatus.textContent = '';
						if (copyLinkStatus) copyLinkStatus.textContent = '';
						if (copyTicketBtn) {
							copyTicketBtn.onclick = async () => {
								try {
									await navigator.clipboard.writeText(ticket);
									if (copyTicketStatus) copyTicketStatus.textContent = 'Copied';
									setStatus('Pairing ticket copied to clipboard.', 'ok');
								} catch (_e) {
									if (copyTicketStatus) copyTicketStatus.textContent = 'Copy failed';
								}
							};
						}
						if (copyLinkBtn) {
							copyLinkBtn.onclick = async () => {
								try {
									await navigator.clipboard.writeText(url);
									if (copyLinkStatus) copyLinkStatus.textContent = 'Copied';
									setStatus('Pairing link copied to clipboard.', 'ok');
								} catch (_e) {
									if (copyLinkStatus) copyLinkStatus.textContent = 'Copy failed';
								}
							};
						}
						if (dismissBtn) {
							dismissBtn.onclick = () => hideTicketBox();
						}
						if (box) box.hidden = false;
						navigator.clipboard.writeText(url).catch(() => {});
						setStatus((heading || 'Re-enrollment ticket ready') + ' (valid 5 min, single use): ' + url, 'ok');
					}
					function showLoggedOut(msg, kind) {
						adminBearerToken = null;
						hideTicketBox();
						const atokenEl = document.getElementById('atoken');
						if (atokenEl) atokenEl.value = '';
						document.getElementById('loggedin').hidden = true;
						const loginForm = document.getElementById('login');
						loginForm.hidden = false;
						loginForm.querySelector('fieldset').disabled = false;
						if (msg) setStatus(msg, kind);
						checkPasskeyAvailability().finally(() => {
							const pkBox = document.getElementById('passkeylogin');
							const pkBtn = document.getElementById('passkeyloginbtn');
							if (pkBox && !pkBox.hidden && pkBtn) {
								pkBtn.focus();
							} else if (atokenEl) {
								atokenEl.focus();
							}
						});
					}
					async function publicReq(data) {
						const resp = await fetch('tid.dly', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ tiddlypwa: 1, ...data }),
						});
						return resp;
					}
					async function serverReq(data) {
						setStatus('');
						const headers = { 'Content-Type': 'application/json' };
						const payload = { tiddlypwa: 1, ...data };
						if (adminBearerToken) {
							headers['Authorization'] = 'Bearer ' + adminBearerToken;
						} else {
							payload.atoken = document.getElementById('atoken').value;
						}
						let resp;
						try {
							resp = await fetch('tid.dly', {
								method: 'POST',
								headers,
								body: JSON.stringify(payload),
							});
						} catch (_e) {
							setStatus('Network error contacting sync server.');
							return false;
						}
						if (!resp.ok) {
							const errCode = await resp.json().then((j) => j && j.error).catch(() => null);
							const msg = (errCode && knownErrors[errCode]) || errCode || ('Server returned error ' + resp.status);
							if (resp.status === 401 && adminBearerToken) {
								showLoggedOut('Admin session expired - sign in again.');
								return false;
							}
							setStatus(msg);
							return false;
						}
						return resp;
					}
					async function refreshPasskeys() {
						const resp = await serverReq({ op: 'admin_passkey_list' });
						if (!resp) return;
						const { passkeys } = await resp.json();
						const rows = document.getElementById('passkeyrows');
						rows.replaceChildren();
						if (!passkeys || passkeys.length === 0) {
							const tr = document.createElement('tr');
							const td = document.createElement('td');
							td.colSpan = 4;
							td.className = 'muted';
							td.innerText = 'No admin passkeys registered yet.';
							tr.appendChild(td);
							rows.appendChild(tr);
							return;
						}
						for (const pk of passkeys) {
							const tr = document.createElement('tr');
							const label = pk.label || 'Admin Passkey';
							const labelTd = document.createElement('td');
							labelTd.innerText = label;
							tr.appendChild(labelTd);
							const createdTd = document.createElement('td');
							createdTd.innerText = formatDate(pk.createdAt);
							tr.appendChild(createdTd);
							const usedTd = document.createElement('td');
							usedTd.innerText = formatDate(pk.lastUsedAt);
							tr.appendChild(usedTd);
							const actTd = document.createElement('td');
							const delBtn = document.createElement('button');
							delBtn.type = 'button';
							delBtn.innerText = 'Remove';
							delBtn.setAttribute('aria-label', 'Remove passkey ' + label);
							delBtn.onclick = async () => {
								if (!confirm('Remove passkey "' + label + '"?')) return;
								delBtn.disabled = true;
								try {
									const r = await serverReq({ op: 'admin_passkey_delete', credId: pk.credId });
									if (r) {
										await refreshPasskeys();
										setStatus('Passkey removed.', 'ok');
									}
								} finally {
									delBtn.disabled = false;
								}
							};
							actTd.appendChild(delBtn);
							tr.appendChild(actTd);
							rows.appendChild(tr);
						}
					}
					async function registerAdminPasskey(label) {
						if (!window.isSecureContext) {
							setStatus('Passkeys require HTTPS (or localhost).');
							return false;
						}
						if (!window.PublicKeyCredential || !navigator.credentials) {
							setStatus('WebAuthn Passkeys are not supported in this browser.');
							return false;
						}
						const regBtn = document.getElementById('registerpasskey');
						if (regBtn) regBtn.disabled = true;
						try {
							const optResp = await serverReq({ op: 'admin_passkey_register_options' });
							if (!optResp) return false;
							const { challengeId, options } = await optResp.json();
							const publicKey = {
								...options,
								challenge: b64urlToBuf(options.challenge),
								user: { ...options.user, id: b64urlToBuf(options.user.id) },
								excludeCredentials: (options.excludeCredentials || []).map((c) => ({
									...c,
									id: b64urlToBuf(c.id),
								})),
							};
							let cred;
							try {
								cred = await navigator.credentials.create({ publicKey });
							} catch (e) {
								setStatus(e && e.name === 'NotAllowedError' ? 'Passkey registration cancelled.' : ('Passkey error: ' + (e.message || e)));
								return false;
							}
							if (!cred) return false;
							const regResponse = {
								id: cred.id,
								rawId: bufToB64url(cred.rawId),
								type: cred.type,
								authenticatorAttachment: cred.authenticatorAttachment || undefined,
								clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
								response: {
									clientDataJSON: bufToB64url(cred.response.clientDataJSON),
									attestationObject: bufToB64url(cred.response.attestationObject),
									transports: cred.response.getTransports ? cred.response.getTransports() : undefined,
								},
							};
							const verResp = await serverReq({
								op: 'admin_passkey_register_verify',
								challengeId,
								label,
								response: regResponse,
							});
							if (verResp) {
								await refreshPasskeys();
								setStatus('Passkey registered.', 'ok');
								return true;
							}
							return false;
						} catch (e) {
							setStatus('Passkey registration error: ' + (e && e.message ? e.message : e));
							return false;
						} finally {
							if (regBtn) regBtn.disabled = false;
						}
					}
					async function signInWithPasskey() {
						setStatus('');
						if (!window.isSecureContext) {
							setStatus('Passkeys require HTTPS (or localhost).');
							return;
						}
						if (!window.PublicKeyCredential || !navigator.credentials) {
							setStatus('WebAuthn Passkeys are not supported in this browser.');
							return;
						}
						const pkLoginBtn = document.getElementById('passkeyloginbtn');
						if (pkLoginBtn) pkLoginBtn.disabled = true;
						try {
							const optResp = await publicReq({ op: 'admin_passkey_auth_options' });
							if (!optResp.ok) {
								const errCode = await optResp.json().then((j) => j && j.error).catch(() => null);
								setStatus((errCode && knownErrors[errCode]) || errCode || 'Could not start passkey sign-in');
								return;
							}
							const { challengeId, options } = await optResp.json();
							const publicKey = {
								...options,
								challenge: b64urlToBuf(options.challenge),
								allowCredentials: (options.allowCredentials || []).map((c) => ({
									...c,
									id: b64urlToBuf(c.id),
								})),
							};
							let cred;
							try {
								cred = await navigator.credentials.get({ publicKey });
							} catch (e) {
								setStatus(e && e.name === 'NotAllowedError' ? 'Passkey sign-in cancelled.' : ('Passkey error: ' + (e.message || e)));
								return;
							}
							if (!cred) return;
							const authResponse = {
								id: cred.id,
								rawId: bufToB64url(cred.rawId),
								type: cred.type,
								authenticatorAttachment: cred.authenticatorAttachment || undefined,
								clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
								response: {
									clientDataJSON: bufToB64url(cred.response.clientDataJSON),
									authenticatorData: bufToB64url(cred.response.authenticatorData),
									signature: bufToB64url(cred.response.signature),
									userHandle: cred.response.userHandle ? bufToB64url(cred.response.userHandle) : undefined,
								},
							};
							const verResp = await publicReq({
								op: 'admin_passkey_auth_verify',
								challengeId,
								response: authResponse,
							});
							if (!verResp.ok) {
								const errCode = await verResp.json().then((j) => j && j.error).catch(() => null);
								setStatus((errCode && knownErrors[errCode]) || errCode || 'Passkey sign-in failed');
								return;
							}
							const { bearerToken, label } = await verResp.json();
							adminBearerToken = bearerToken;
							const ok = await refreshTokens();
							if (ok) {
								document.getElementById('endpoint').textContent = new URL('tid.dly', document.location).toString();
								document.getElementById('sessionbadge').textContent = 'Signed in via Passkey (' + (label || 'Admin Passkey') + ') - 30m idle session';
								document.getElementById('loggedin').hidden = false;
								document.getElementById('login').hidden = true;
								document.getElementById('passkeylogin').hidden = true;
								refreshPasskeys();
							}
						} catch (_e) {
							setStatus('Network or browser error during passkey sign-in.');
						} finally {
							if (pkLoginBtn) pkLoginBtn.disabled = false;
						}
					}
					async function checkPasskeyAvailability() {
						const pkBox = document.getElementById('passkeylogin');
						const ipNote = document.getElementById('passkeyipnote');
						const pkForm = document.getElementById('passkeyform');
						const rawIp = isIpHost();
						const insecure = !window.isSecureContext;
						const unsupported = !window.PublicKeyCredential || !navigator.credentials;
						const blocked = rawIp || insecure || unsupported;
						if (ipNote) {
							if (rawIp) {
								ipNote.textContent = 'Passkeys require a hostname (localhost or HTTPS domain). You are accessing via an IP address; use your Admin Token to log in here.';
							} else if (insecure) {
								ipNote.textContent = 'Passkeys require HTTPS (or localhost). Access this Control Panel over HTTPS to register or sign in with a Passkey.';
							} else if (unsupported) {
								ipNote.textContent = 'WebAuthn Passkeys are not supported in this browser; use your Admin Token instead.';
							}
							ipNote.hidden = !blocked;
						}
						if (pkForm) pkForm.hidden = blocked;
						if (blocked) {
							if (pkBox) pkBox.hidden = true;
							return;
						}
						try {
							const resp = await publicReq({ op: 'admin_passkey_status' });
							if (resp.ok) {
								const { passkeyCount } = await resp.json();
								if (pkBox) pkBox.hidden = !(passkeyCount > 0);
							}
						} catch (_e) {
							if (pkBox) pkBox.hidden = true;
						}
					}
					async function refreshTokens() {
						const resp = await serverReq({ op: 'list' });
						if (!resp) return false;
						const { wikis } = await resp.json();
						const wikirows = document.getElementById('wikirows');
						wikirows.replaceChildren();
						for (const { token, note, salt, tidsize, reauthRequired, activeDeviceCount } of wikis) {
							const tr = document.createElement('tr');
							const noteTd = document.createElement('td');
							noteTd.textContent = note ?? '-';
							if (reauthRequired) {
								const badge = document.createElement('span');
								badge.className = 'reauth-badge';
								badge.textContent = 'Re-enrollment required';
								noteTd.appendChild(badge);
							}
							tr.appendChild(noteTd);
							const tokenTd = document.createElement('td');
							tokenTd.innerText = token;
							tokenTd.style.cursor = 'pointer';
							tokenTd.title = 'Click to copy token';
							tokenTd.onclick = () => {
								navigator.clipboard.writeText(token);
								const orig = tokenTd.innerText;
								tokenTd.innerText = 'Copied!';
								setTimeout(() => tokenTd.innerText = orig, 1200);
							};
							tr.appendChild(tokenTd);
							const saltTd = document.createElement('td');
							saltTd.innerText = salt ?? '-';
							tr.appendChild(saltTd);
							const devCount = Number(activeDeviceCount) || 0;
							const devTd = document.createElement('td');
							devTd.innerText = devCount === 1 ? '1 paired' : (devCount + ' paired');
							tr.appendChild(devTd);
							const tidsizeTd = document.createElement('td');
							tidsizeTd.innerText = tidsize > 0 ? formatBytes(tidsize) : '-';
							tr.appendChild(tidsizeTd);
							const appsizeTd = document.createElement('td');
							const appsizeA = document.createElement('a');
							appsizeA.href = wikiLaunchUrl(token);
							appsizeA.target = '_blank';
							appsizeA.rel = 'noopener noreferrer';
							appsizeA.innerText = defaultAppLabel;
							appsizeTd.appendChild(appsizeA);
							tr.appendChild(appsizeTd);
							const btnsTd = document.createElement('td');
							const btnOpen = document.createElement('button');
							btnOpen.type = 'button';
							btnOpen.innerText = 'Open App';
							if (devCount > 0) {
								btnOpen.title = 'Open wiki on an already-paired browser. Use Pair New Browser for a new browser or device.';
							}
							btnOpen.onclick = () => {
								window.open(wikiLaunchUrl(token), '_blank', 'noopener,noreferrer');
							};
							btnsTd.appendChild(btnOpen);
							const btnReauth = document.createElement('button');
							btnReauth.type = 'button';
							btnReauth.innerText = 'Clear Auth';
							btnReauth.onclick = async () => {
								if (!confirm('Do you really want to clear authentication checks and disconnect all devices for the wiki with token ' + token + '?')) return;
								const rResp = await serverReq({ op: 'reauth', token });
								if (!rResp) return;
								const data = await rResp.json();
								await refreshTokens();
								if (data && data.ticket) {
									showReenrollmentTicket(token, data.ticket, data.expiresAt, 'Auth cleared - one-time re-enrollment ticket');
								}
							};
							btnsTd.appendChild(btnReauth);
							if (reauthRequired) {
								const btnMint = document.createElement('button');
								btnMint.type = 'button';
								btnMint.innerText = 'Mint Re-enrollment Ticket';
								btnMint.onclick = async () => {
									const mResp = await serverReq({ op: 'admin_pairing_ticket', token });
									if (!mResp) return;
									const data = await mResp.json();
									if (data && data.ticket) {
										showReenrollmentTicket(token, data.ticket, data.expiresAt, 'New re-enrollment ticket minted');
									}
								};
								btnsTd.appendChild(btnMint);
							}
							const btnDel = document.createElement('button');
							btnDel.type = 'button';
							btnDel.innerText = 'Delete';
							btnDel.onclick = () => {
								if (!confirm('Do you really want to delete the wiki with token ' + token + '?')) return;
								serverReq({ op: 'delete', token }).then(() => document.getElementById('refresh').click());
							};
							btnsTd.appendChild(btnDel);
							const btnPair = document.createElement('button');
							btnPair.type = 'button';
							btnPair.innerText = 'Pair New Browser';
							btnPair.title = 'Generate a one-time pairing link to sign in on another browser or device';
							btnPair.onclick = async () => {
								const pResp = await serverReq({ op: 'admin_pairing_ticket', token });
								if (!pResp) return;
								const { ticket, expiresAt } = await pResp.json();
								if (!ticket) return;
								showReenrollmentTicket(token, ticket, expiresAt, 'One-time pairing link ready');
							};
							btnsTd.appendChild(btnPair);
							tr.appendChild(btnsTd);
							wikirows.appendChild(tr);
						}
						return true;
					}
					window.addEventListener('DOMContentLoaded', (_) => {
						checkPasskeyAvailability();
						const pkLoginBtn = document.getElementById('passkeyloginbtn');
						if (pkLoginBtn) pkLoginBtn.onclick = () => signInWithPasskey();
						const loginForm = document.getElementById('login');
						loginForm.onsubmit = (e) => {
							e.preventDefault();
							adminBearerToken = null;
							loginForm.querySelector('fieldset').disabled = true;
							refreshTokens().then((suc) => {
								document.getElementById('endpoint').textContent = new URL('tid.dly', document.location).toString();
								document.getElementById('sessionbadge').textContent = 'Signed in via Admin Token';
								document.getElementById('loggedin').hidden = !suc;
								loginForm.hidden = suc;
								if (suc) document.getElementById('passkeylogin').hidden = true;
								loginForm.querySelector('fieldset').disabled = suc;
								if (suc) refreshPasskeys();
							}).catch((e) => {
								console.error(e);
								setStatus('Unexpected error!');
								loginForm.querySelector('fieldset').disabled = false;
							});
						};
						const logoutBtn = document.getElementById('logout');
						if (logoutBtn) {
							logoutBtn.onclick = async () => {
								if (adminBearerToken) {
									await serverReq({ op: 'admin_logout' }).catch(() => {});
								}
								showLoggedOut('Signed out.', 'ok');
							};
						}
						const pkForm = document.getElementById('passkeyform');
						if (pkForm) {
							pkForm.onsubmit = async (e) => {
								e.preventDefault();
								const input = document.getElementById('passkeylabel');
								const label = input ? input.value : '';
								const ok = await registerAdminPasskey(label);
								if (ok && input) input.value = '';
							};
						}
						const refreshBtn = document.getElementById('refresh');
						const createBtn = document.getElementById('create');
						const createForm = document.getElementById('createform');
						const newNoteInput = document.getElementById('newnote');
						const createCancel = document.getElementById('createcancel');
						refreshBtn.onclick = () => {
							refreshBtn.disabled = createBtn.disabled = true;
							refreshTokens().then(() => {
								refreshBtn.disabled = createBtn.disabled = false;
							}).catch((e) => {
								console.error(e);
								setStatus('Unexpected error!');
								refreshBtn.disabled = createBtn.disabled = false;
							});
						};
						createBtn.onclick = () => {
							createForm.hidden = false;
							newNoteInput.focus();
						};
						createCancel.onclick = () => {
							newNoteInput.value = '';
							createForm.hidden = true;
						};
						createForm.onsubmit = (e) => {
							e.preventDefault();
							const note = newNoteInput.value;
							newNoteInput.value = '';
							createForm.hidden = true;
							serverReq({ op: 'create', note }).then(async (resp) => {
								if (resp) {
									refreshBtn.click();
									const data = await resp.json();
									if (data && data.token) {
										window.open(wikiLaunchUrl(data.token), '_blank', 'noopener,noreferrer');
									}
								}
							});
						};
					});
				</script>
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
				method: 'GET',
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

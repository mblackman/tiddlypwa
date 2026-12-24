export type Wiki = {
	token: string;
	authcode?: string;
	salt?: string;
	note?: string;
	watcher_pubkey?: string;
	tombstone_horizon?: number;
	last_mtime?: number;
	next_seq?: number;
	min_retained_seq?: number;
	key_envelope?: string | null;
	key_envelope_version?: number;
	require_device_auth?: number;
	vault_admin_key?: string | null;
	reauth_required?: number;
	custom_domain?: string | null;
};

export type UpdateKeyEnvelopeResult =
	| { ok: true; version: number }
	| { ok: false; conflict: true; currentEnvelope: string | null; currentVersion: number };

export type WikiSummary = {
	token: string;
	hasAuthcode: boolean;
	reauthRequired: boolean;
	salt?: string;
	note?: string;
	customDomain?: string | null;
	watcher_pubkey?: string;
	tidsize: number;
};

export type WikiAdminSummary = WikiSummary & {
	encryptionVersion: 0 | 1 | 2;
	keyEnvelopeVersion: number;
	hasRecoveryKey: boolean;
	prfSlotCount: number;
	hasVaultAdminKey: boolean;
	hasWatcherPubKey: boolean;
	activeTiddlers: number;
	tombstones: number;
	separateBodyBlobs: number;
	lastMtime: number;
	nextSeq: number;
	activeDeviceCount: number;
	revokedDeviceCount: number;
	pushSubCount: number;
	watcherCount: number;
	watcherErrorCount: number;
	pendingPatchCount: number;
	scheduledNotifCount: number;
	activeShareCount: number;
	pendingSeed?: PendingWikiSeedMeta | null;
};

export type WikiTemplateRow = {
	template_id: string;
	name: string;
	description: string;
	source_filename: string;
	sha256: string;
	seed_br: Uint8Array;
	raw_size: number;
	tiddler_count: number;
	plugin_count: number;
	theme_count: number;
	summary_json: string;
	created_at: number;
	updated_at: number;
};

export type WikiTemplateSummary = {
	templateId: string;
	name: string;
	description: string;
	sourceFilename: string;
	sha256: string;
	rawSize: number;
	compressedSize: number;
	tiddlerCount: number;
	pluginCount: number;
	themeCount: number;
	summaryJson: string;
	createdAt: number;
	updatedAt: number;
};

export type PendingWikiSeedRow = {
	token: string;
	template_id: string | null;
	template_name: string;
	sha256: string;
	seed_br: Uint8Array;
	raw_size: number;
	tiddler_count: number;
	plugin_count: number;
	theme_count: number;
	created_at: number;
};

export type PendingWikiSeedMeta = {
	templateId: string | null;
	templateName: string;
	sha256: string;
	rawSize: number;
	tiddlerCount: number;
	pluginCount: number;
	themeCount: number;
	createdAt: number;
};

export type AdminDeviceInfo = {
	deviceId: string;
	hasPush: boolean;
	createdAt: number;
	lastSeenAt: number;
	revokedAt: number | null;
	wipeRequested: boolean;
};

export type AdminShareInfo = {
	shareId: string;
	createdAt: number;
	expiresAt: number;
	maxViews: number | null;
	viewsUsed: number;
	sizeBytes: number;
};

export type AdminWatcherInfo = {
	watcherId: string;
	scheduleCron: string;
	timezone: string;
	allowedHosts: string;
	lastRunAt: number;
	lastError: string | null;
	pendingPatchCount: number;
};

export type AdminPushSubInfo = {
	endpointHost: string;
	uaHint: string | null;
	createdAt: number;
};

export type AdminScheduledNotifInfo = {
	scheduleId: string;
	triggerAt: number;
	createdAt: number;
};

export type WikiAdminDetail = {
	summary: WikiAdminSummary;
	devices: AdminDeviceInfo[];
	shares: AdminShareInfo[];
	watchers: AdminWatcherInfo[];
	pushSubscriptions: AdminPushSubInfo[];
	scheduledNotifications: AdminScheduledNotifInfo[];
	activePairingSessions: number;
};

export type DbDiagnostics = {
	schemaVersion: number;
	isFileBacked: boolean;
	dbName: string;
	dbSizeBytes: number | null;
	walSizeBytes: number | null;
	pageCount: number;
	pageSize: number;
	freelistCount: number;
	tombstoneHorizon: number;
};

export type DbForeignKeyViolation = {
	table: string;
	rowid: number | null;
	parent: string;
	fkid: number;
};

export type DbVerifyResult = {
	ok: boolean;
	integrityCheck: string[];
	foreignKeyViolations: DbForeignKeyViolation[];
};

export type DbGcResult = {
	dryRun: boolean;
	vacuumed: boolean;
	orphanedChildRows: Record<string, number>;
	totalOrphanedChildRows: number;
	sizeBeforeBytes: number | null;
	sizeAfterBytes: number | null;
};

export type Tiddler = {
	thash: Uint8Array;
	iv?: Uint8Array;
	ct?: Uint8Array;
	sbiv?: Uint8Array;
	sbct?: Uint8Array;
	mtime: Date;
	deleted: boolean;
	serverSeq?: number;
	baseSeq?: number | null;
	baseMtime?: Date | null;
	retainPayload?: boolean;
};

export type PushSubscriptionRow = {
	token: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	ua_hint?: string | null;
	created_at: number;
};

export type WatcherModuleRow = {
	token: string;
	watcher_id: string;
	code_hash: string;
	code_source: string;
	allowed_hosts: string;
	schedule_cron: string;
	timezone: string;
	watched_items: string;
	signature: string;
	state_json: string;
	last_run_at: number;
	last_error?: string | null;
};

export type PendingWatcherPatchRow = {
	patch_id: string;
	token: string;
	watcher_id: string;
	patch_json: string;
	created_at: number;
};

export type ScheduledNotificationRow = {
	token: string;
	schedule_id: string;
	trigger_at: number;
	payload_json: string;
	target_endpoint?: string | null;
	created_at: number;
};

export type WikiDeviceRow = {
	token: string;
	device_id: string;
	public_key: string;
	enc_meta_iv?: Uint8Array | null;
	enc_meta_ct?: Uint8Array | null;
	push_endpoint?: string | null;
	created_at: number;
	last_seen_at: number;
	revoked_at?: number | null;
	wipe_requested: number;
};

export type PairingSessionRow = {
	session_id: string;
	token: string;
	short_code: string;
	flow_type: 'trusted_init' | 'new_device_init';
	eph_pub_a?: string | null;
	eph_pub_b?: string | null;
	device_id_b?: string | null;
	device_pub_b?: string | null;
	device_hint?: string | null;
	enc_payload?: string | null;
	has_dek_payload: number;
	status: 'pending' | 'claimed' | 'approved';
	attempts: number;
	created_at: number;
	expires_at: number;
};

export type SharedTiddlerRow = {
	share_id: string;
	token: string;
	iv: Uint8Array;
	ct: Uint8Array;
	meta_iv?: Uint8Array | null;
	meta_ct?: Uint8Array | null;
	created_at: number;
	expires_at: number;
	max_views?: number | null;
	views_used: number;
	revoked_at?: number | null;
	size_bytes: number;
};

export type SharedTiddlerMeta = Omit<SharedTiddlerRow, 'iv' | 'ct'>;

export type ConsumeShareResult =
	| {
		ok: true;
		share: SharedTiddlerRow;
		remainingViews: number | null;
		burned: boolean;
	}
	| {
		ok: false;
		reason: 'not_found' | 'expired' | 'revoked' | 'exhausted';
	};

export type AdminPasskeyRow = {
	cred_id: string;
	public_key: Uint8Array;
	sign_count: number;
	transports?: string | null;
	label: string;
	created_at: number;
	last_used_at: number;
};

export type LegacyWikiPluginsRow = {
	plugins_br: Uint8Array;
	count: number;
	rawsize: number;
	updated_at: number;
};

export interface Datastore {
	transaction(f: () => void): void;
	getServerConfig(key: string): string | undefined;
	setServerConfig(key: string, value: string): void;
	deleteServerConfig(key: string): boolean;
	getWiki(token: string): Wiki | undefined;
	getWikiByHalftoken(halftoken: string): Wiki | undefined;
	getWikiByPrefix(halftoken: string): Wiki | undefined;
	getWikiByDomain(domain: string): Wiki | undefined;
	listWikis(): Array<WikiSummary>;
	listWikisRich(nowMs?: number): Array<WikiAdminSummary>;
	getWikiAdminDetail(token: string, nowMs?: number): WikiAdminDetail | undefined;
	createWiki(token: string, note?: string, customDomain?: string | null): void;
	updateWikiNote(token: string, note: string | null): boolean;
	updateWikiDomain(
		token: string,
		customDomain: string | null,
	): { ok: true } | { ok: false; reason: 'not_found' | 'conflict' };
	listCustomDomains(): string[];
	updateWikiAuthcode(token: string, authcode?: string | null): void;
	updateWikiSalt(token: string, salt: string): void;
	updateWikiWatcherPubKey(token: string, pubkey?: string | null): void;
	bindWikiAuthcodeIfUnset(token: string, authcode: string): boolean;
	bindWikiSaltIfUnset(token: string, salt: string): boolean;
	bindWikiWatcherPubKeyIfUnset(token: string, pubkey: string): boolean;
	bindWikiVaultAdminKeyIfUnset(token: string, vaultAdminKey: string): boolean;
	updateWikiKeyEnvelope(
		token: string,
		envelopeJson: string,
		expectedVersion: number,
		salt?: string,
	): UpdateKeyEnvelopeResult;
	clearWikiAuth(token: string): void;
	clearWikiReauthRequired(token: string): void;
	deleteWiki(token: string): void;
	getTiddler(token: string, thash: Uint8Array): Tiddler | undefined;
	getTiddlersByThashes(token: string, thashes: Uint8Array[]): Tiddler[];
	getWikiSeqState(token: string): { nextSeq: number; minRetainedSeq: number };
	listLiveThashes(token: string): Uint8Array[];
	tiddlersChangedSinceSeq(token: string, sinceSeq: number, maxSeq: number, limit: number): Tiddler[];
	maxMtime(token: string): number;
	healthCheck(): boolean;
	checkpointAndClose(): void;
	upsertTiddler(
		token: string,
		tiddler: Tiddler,
		writeMtimeMs?: number,
	): { success: boolean; conflict?: boolean; serverSeq?: number; mtime?: number };
	getTombstoneHorizon(): number;
	stripExpiredTrashPayloads?(cutoffMs?: number): number;
	pruneTombstones(cutoffMs: number): number;
	upsertPushSubscription(sub: PushSubscriptionRow): void;
	enforcePushSubscriptionCap(token: string, maxSubs?: number): void;
	deletePushSubscription(token: string, endpoint: string): void;
	deleteAllPushSubscriptions(token: string): void;
	listPushSubscriptions(token: string): Array<PushSubscriptionRow>;
	upsertWatcherModule(watcher: Omit<WatcherModuleRow, 'state_json' | 'last_run_at' | 'last_error'>): void;
	deleteWatcherModule(token: string, watcherId: string): void;
	getWatcherModule(token: string, watcherId: string): WatcherModuleRow | undefined;
	listWatcherModules(token: string): Array<WatcherModuleRow>;
	getAllWatcherModules(): Array<WatcherModuleRow>;
	updateWatcherRunState(
		token: string,
		watcherId: string,
		stateJson: string,
		lastRunAt: number,
		lastError?: string | null,
	): void;
	upsertPendingPatch(patch: PendingWatcherPatchRow): void;
	listPendingPatches(token: string): Array<PendingWatcherPatchRow>;
	deletePendingPatches(token: string, patchIds: string[]): void;
	deletePendingPatchesForWatcher(token: string, watcherId: string): number;
	upsertScheduledNotification(row: ScheduledNotificationRow): void;
	deleteScheduledNotifications(token: string, scheduleIds: string[]): void;
	deleteScheduledNotificationIfUnchanged(token: string, scheduleId: string, createdAt: number): boolean;
	runMaintenance(nowMs: number): { prunedPatches: number };
	listDueScheduledNotifications(nowMs: number): Array<ScheduledNotificationRow>;
	listScheduledNotifications(token: string): Array<ScheduledNotificationRow>;
	upsertWikiDevice(
		device: Omit<WikiDeviceRow, 'revoked_at' | 'wipe_requested'> & {
			revoked_at?: number | null;
			wipe_requested?: number;
		},
		maxDevicesPerWiki?: number,
	): { ok: boolean; reason?: 'limit' | 'revoked' };
	getWikiDevice(token: string, deviceId: string): WikiDeviceRow | undefined;
	hasActiveWikiDevice?(deviceId: string): boolean;
	listWikiDevices(token: string): Array<WikiDeviceRow>;
	renameWikiDevice(
		token: string,
		deviceId: string,
		encMetaIv: Uint8Array | null,
		encMetaCt: Uint8Array | null,
	): boolean;
	touchWikiDeviceLastSeen(token: string, deviceId: string, nowMs: number, minIntervalMs?: number): boolean;
	revokeWikiDevice(
		token: string,
		deviceId: string,
		nowMs: number,
		wipeRequested?: boolean,
	): { revoked: boolean; pushEndpoint?: string | null };
	createPairingSession(
		session: Omit<PairingSessionRow, 'attempts' | 'has_dek_payload'> & { has_dek_payload?: number },
		maxActivePerWiki?: number,
	): { ok: boolean; reason?: 'limit' | 'duplicate' };
	getPairingSession(sessionId: string): PairingSessionRow | undefined;
	getPairingSessionByCode(token: string, shortCode: string): PairingSessionRow | undefined;
	claimPairingSession(
		sessionId: string,
		patch: { eph_pub_b: string; device_id_b: string; device_pub_b: string; device_hint?: string | null },
	): boolean;
	incrementPairingAttempts(sessionId: string): number;
	approvePairingSession(
		sessionId: string,
		patch: {
			eph_pub_a?: string | null;
			enc_payload: string;
			has_dek_payload: number;
			expires_at: number;
		},
	): boolean;
	consumePairingSession(sessionId: string, deviceIdB: string, nowMs?: number): PairingSessionRow | undefined;
	deletePairingSession(sessionId: string): boolean;
	deleteExpiredPairingSessions(nowMs?: number): number;
	createShare(
		share: Omit<SharedTiddlerRow, 'views_used' | 'revoked_at' | 'size_bytes'> & { size_bytes?: number },
		maxActivePerWiki?: number,
	): { ok: boolean; reason?: 'duplicate' | 'limit' };
	getShareMeta(shareId: string): SharedTiddlerMeta | undefined;
	fetchAndConsumeShare(shareId: string, nowMs?: number): ConsumeShareResult;
	listShares(token: string, nowMs?: number): Array<SharedTiddlerMeta>;
	revokeShare(token: string, shareId: string, nowMs?: number): boolean;
	pruneExpiredShares(nowMs?: number): number;
	listAdminPasskeys(): Array<AdminPasskeyRow>;
	getAdminPasskey(credId: string): AdminPasskeyRow | undefined;
	addAdminPasskey(row: AdminPasskeyRow, maxPasskeys?: number): { ok: boolean; reason?: 'limit' | 'duplicate' };
	updateAdminPasskeyUsage(credId: string, signCount: number, lastUsedAt: number): boolean;
	renameAdminPasskey(credId: string, label: string): boolean;
	deleteAdminPasskey(credId: string): boolean;
	countAdminPasskeys(): number;
	getDbDiagnostics(): DbDiagnostics;
	runIntegrityVerify(): DbVerifyResult;
	runOnlineGc(options?: { dryRun?: boolean; vacuum?: boolean }): DbGcResult;
	createOnlineBackupFile(tmpPath: string): Promise<void>;
	getLegacyWikiPlugins(token: string): LegacyWikiPluginsRow | undefined;
	deleteLegacyWikiPlugins(token: string): boolean;
	listWikiTemplates(): Array<WikiTemplateSummary>;
	getWikiTemplate(templateId: string): WikiTemplateRow | undefined;
	upsertWikiTemplate(row: WikiTemplateRow, maxTemplates?: number): { ok: boolean; reason?: 'limit' };
	updateWikiTemplateMeta(templateId: string, patch: { name: string; description: string }, updatedAt: number): boolean;
	deleteWikiTemplate(templateId: string): boolean;
	setPendingWikiSeed(seed: PendingWikiSeedRow): void;
	getPendingWikiSeed(token: string): PendingWikiSeedRow | undefined;
	getPendingWikiSeedMeta(token: string): PendingWikiSeedMeta | undefined;
	consumePendingWikiSeed(token: string, expectedSha256?: string): boolean;
}

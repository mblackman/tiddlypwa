export interface AdminWikiSummary {
	token: string;
	hasAuthcode: boolean;
	reauthRequired: boolean;
	salt?: string;
	note?: string;
	customDomain?: string | null;
	watcher_pubkey?: string;
	tidsize: number;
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
	sseConnectionCount: number;
	onlineDeviceCount: number;
	pendingSeed?: {
		templateId: string | null;
		templateName: string;
		sha256: string;
		rawSize: number;
		tiddlerCount: number;
		pluginCount: number;
		themeCount: number;
		createdAt: number;
	} | null;
}

export interface AdminTemplatePluginItem {
	title: string;
	name?: string;
	version?: string;
	description?: string;
}

export interface AdminTemplateSummaryDetails {
	plugins: AdminTemplatePluginItem[];
	themes: AdminTemplatePluginItem[];
	languages: AdminTemplatePluginItem[];
	sampleTitles: string[];
	strippedCount: number;
	sourceFormat: 'html' | 'json';
	sourceTwVersion?: string;
}

export interface AdminTemplateItem {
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
	summary: AdminTemplateSummaryDetails;
	createdAt: number;
	updatedAt: number;
	source: 'db' | 'env';
}

export interface AdminTemplateListResponse {
	configuredDefaultTemplateId: string | null;
	effectiveDefaultTemplateId: string;
	envTemplate: AdminTemplateItem | null;
	templates: AdminTemplateItem[];
}

export interface AdminTemplateUploadResponse {
	ok: boolean;
	template: AdminTemplateItem;
	strippedCount: number;
	effectiveDefaultTemplateId: string;
}

export interface AdminDeviceItem {
	deviceId: string;
	hasPush: boolean;
	createdAt: number;
	lastSeenAt: number;
	revokedAt: number | null;
	wipeRequested: boolean;
	isOnline: boolean;
}

export interface AdminShareItem {
	shareId: string;
	createdAt: number;
	expiresAt: number;
	maxViews: number | null;
	viewsUsed: number;
	sizeBytes: number;
}

export interface AdminWatcherItem {
	watcherId: string;
	scheduleCron: string;
	timezone: string;
	allowedHosts: string;
	lastRunAt: number;
	lastError: string | null;
	pendingPatchCount: number;
}

export interface AdminPushSubItem {
	endpointHost: string;
	uaHint: string | null;
	createdAt: number;
}

export interface AdminScheduledNotifItem {
	scheduleId: string;
	triggerAt: number;
	createdAt: number;
}

export interface AdminWikiDetail {
	summary: AdminWikiSummary;
	devices: AdminDeviceItem[];
	shares: AdminShareItem[];
	watchers: AdminWatcherItem[];
	pushSubscriptions: AdminPushSubItem[];
	scheduledNotifications: AdminScheduledNotifItem[];
	activePairingSessions: number;
}

export interface AdminPasskeyItem {
	credId: string;
	label: string;
	signCount: number;
	createdAt: number;
	lastUsedAt: number;
	transports: string[];
}

export interface AdminPasskeyListResponse {
	passkeys: AdminPasskeyItem[];
	rpId: string | null;
	userId: string;
	activeSessionCount: number;
	currentSessionExpiresAt: number | null;
}

export interface AdminProxyDiagnostics {
	effectiveHost: string;
	effectiveProto: 'http' | 'https';
	effectiveOrigin: string;
	effectiveBasepath: string;
	effectiveClientIp: string;
	sources: {
		host: string;
		proto: string;
		clientIp: string;
		prefix: string;
	};
	rawHeaders: {
		host: string | null;
		xForwardedHost: string | null;
		xForwardedProto: string | null;
		xForwardedFor: string | null;
		xForwardedPrefix: string | null;
		xRealIp: string | null;
		cfConnectingIp: string | null;
		forwarded: string | null;
	};
	warnings: string[];
}

export interface AdminServerStatus {
	nowMs: number;
	startedAt: number;
	uptimeMs: number;
	defaultAppVersion: string;
	defaultAppFiles: Record<string, { rawBytes: number; brotliBytes: number }>;
	defaultTemplate?: {
		id: string;
		name: string;
		source: 'empty' | 'env' | 'db';
		templateCount: number;
	};
	basepath: string;
	corsOrigin: string;
	corsMode?: 'same-origin' | 'wildcard' | 'allowlist';
	corsOrigins?: string[];
	trustProxy: boolean;
	trustProxyHops?: number;
	proxyMode?: 'standard' | 'cloudflare';
	trustForwardedHost?: boolean;
	trustForwardedPrefix?: boolean;
	strictHostRouting?: boolean;
	disableAdmin?: boolean;
	adminHost?: string | null;
	customDomainCount?: number;
	proxyDiagnostics?: AdminProxyDiagnostics;
	maxBodyBytes: number;
	vapidConfigured: boolean;
	vapidSubject: string;
	sse: {
		totalConnections: number;
		activeWikis: number;
		maxTotal: number;
		maxPerWiki: number;
		heartbeatMs: number;
	};
	db: {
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
	activeAdminSessions: number;
}

export interface AdminMaintenanceResult {
	ok: boolean;
	ranAt: number;
	strippedTrash: number;
	prunedTombstones: number;
	prunedShares: number;
	prunedPatches: number;
	prunedPairingSessions: number;
}

export interface AdminDbVerifyResult {
	checkedAt: number;
	ok: boolean;
	integrityCheck: string[];
	foreignKeyViolations: Array<{
		table: string;
		rowid: number | null;
		parent: string;
		fkid: number;
	}>;
}

export interface AdminDbGcResult {
	ok: boolean;
	ranAt: number;
	dryRun: boolean;
	vacuumed: boolean;
	orphanedChildRows: Record<string, number>;
	totalOrphanedChildRows: number;
	sizeBeforeBytes: number | null;
	sizeAfterBytes: number | null;
}

export type WikiFilterMode = 'all' | 'online' | 'reauth' | 'fresh' | 'errors';
export type AdminNavView = 'wikis' | 'templates' | 'security' | 'server';
export type ThemePreference = 'system' | 'light' | 'dark';

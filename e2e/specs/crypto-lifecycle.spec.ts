import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { DEFAULT_REPO_ROOT } from '../harness/build.ts';
import {
	expect,
	getTiddler,
	putTiddler,
	test,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
} from '../harness/index.ts';

const execFileAsync = promisify(execFile);

interface ExportedTiddler {
	title?: string;
	text?: string;
	tags?: string | string[];
	[key: string]: unknown;
}

async function openControlPanelSecurityTab(page: Page): Promise<void> {
	await page.evaluate(() => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();

	const storageAndSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	await expect(storageAndSyncTab).toBeVisible();
	await storageAndSyncTab.click();

	const securityTab = cpFrame.getByRole('tab', { name: 'Security & Lock', exact: true });
	await expect(securityTab).toBeVisible();
	await securityTab.click();
}

async function runDenoCommand(
	args: string[],
	extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.TIDDLYPWA_PASSPHRASE;
	delete env.TIDDLYPWA_RECOVERY_KEY;
	Object.assign(env, extraEnv);

	return await execFileAsync('deno', args, {
		cwd: DEFAULT_REPO_ROOT,
		env,
		maxBuffer: 10 * 1024 * 1024,
	});
}

async function findTidFileContainingTitle(dir: string, title: string): Promise<string | null> {
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith('.tid')) continue;
		const content = await readFile(path.join(dir, entry.name), 'utf8');
		if (content.includes(`title: ${title}\n`) || content.includes(`title: ${title}\r\n`)) {
			return content;
		}
	}
	return null;
}

test.describe('Crypto lifecycle: v2 rotation, recovery key, online backup & offline decrypt', () => {
	test('rotates passphrase, generates recovery key, verifies fresh-context unlocks, and decrypts live backup offline', async ({ page, browser, server, diagnostics }) => {
		test.setTimeout(120_000);

		const wiki = await server.createWiki('crypto-lifecycle');
		const oldPassphrase = 'initial-v1-passphrase-2026!';
		const newPassphrase = 'rotated-v2-passphrase-2026!';
		const authoredTitle = 'CryptoLifecycleSecretNote';
		const authoredText =
			'Pre-rotation encrypted content that must survive rotation, recovery, and offline backup decryption.';

		// 1. Provision wiki, unlock with initial passphrase, author a tiddler, and sync to server
		await unlockFreshWiki(page, wiki, oldPassphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Fresh wikis now initialize on v2 encryption by default and upload the envelope on first sync
		expect((await getTiddler(page, '$:/status/TiddlyPWAEncryptionVersion'))?.text).toBe('v2');
		const initialEnvVersion = await page.evaluate(() => globalThis.$tw!.syncadaptor.keyEnvelopeVersion);
		expect(initialEnvVersion).toBeGreaterThanOrEqual(1);

		await putTiddler(page, {
			title: authoredTitle,
			text: authoredText,
			tags: ['CryptoTest', 'Lifecycle'],
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		// 2. Rotate passphrase via ControlPanel -> Storage and Sync -> Security & Lock
		await openControlPanelSecurityTab(page);
		const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');

		// Verify Advanced section keeps "Trust this device" available while hiding v1-only salt/format fields
		const advancedDetails = cpFrame.getByTestId('security-advanced-details');
		await advancedDetails.locator('> summary').click();
		await expect(cpFrame.getByRole('button', { name: 'Trust this device' })).toBeVisible();
		await expect(cpFrame.getByTestId('crypto-v1-details')).toHaveCount(0);
		await expect(cpFrame.getByTestId('crypto-encryption-version')).toHaveCount(0);

		const passphraseDetails = cpFrame.getByTestId('security-passphrase-details');
		await passphraseDetails.locator('> summary').click();

		const currentPassInput = cpFrame.locator('[data-testid="rotate-current-passphrase"] input');
		const newPassInput = cpFrame.locator('[data-testid="rotate-new-passphrase"] input');
		const confirmPassInput = cpFrame.locator('[data-testid="rotate-confirm-passphrase"] input');
		const rotateBtn = cpFrame.getByTestId('rotate-passphrase-btn');

		await expect(currentPassInput).toBeVisible();
		await currentPassInput.fill(oldPassphrase);
		await newPassInput.fill(newPassphrase);
		await confirmPassInput.fill(newPassphrase);
		await rotateBtn.click();

		await expect(cpFrame.getByTestId('crypto-notice')).toContainText('Passphrase changed successfully', {
			timeout: 30_000,
		});
		expect((await getTiddler(page, '$:/status/TiddlyPWAEncryptionVersion'))?.text).toBe('v2');
		await waitForSyncIdle(page);

		// 3. Verify old passphrase fails and new passphrase succeeds on a fresh browser context
		const rotatedCtx = await browser.newContext();
		try {
			const rotatedPage = await rotatedCtx.newPage();
			const rotatedTicket = await wiki.mintPairingTicket();
			await rotatedPage.goto(
				`${wiki.url}#token=${encodeURIComponent(wiki.token)}&ticket=${encodeURIComponent(rotatedTicket)}`,
				{ waitUntil: 'domcontentloaded' },
			);

			const passInput = rotatedPage.locator('#tiddlypwa-password');
			const submitBtn = rotatedPage.locator('.tiddlypwa-form button[type="submit"]');
			await expect(passInput).toBeVisible();
			await expect(passInput).toBeEnabled();

			// Old passphrase must be rejected
			diagnostics.allowConsoleError(/Unlock failed:/);
			await passInput.fill(oldPassphrase);
			await submitBtn.click();
			await expect(rotatedPage.locator('.tiddlypwa-form-error')).toBeVisible({ timeout: 30_000 });
			await expect(passInput).toBeEnabled();

			// New passphrase unlocks and decrypts pre-rotation tiddler intact
			await passInput.fill(newPassphrase);
			await submitBtn.click();
			await waitForWikiReady(rotatedPage, { timeout: 30_000 });
			expect(await waitForSyncIdle(rotatedPage)).toBe('synced');

			await expect
				.poll(async () => (await getTiddler(rotatedPage, authoredTitle))?.text)
				.toBe(authoredText);
			expect((await getTiddler(rotatedPage, authoredTitle))?.tags).toEqual([
				'CryptoTest',
				'Lifecycle',
			]);
		} finally {
			await rotatedCtx.close();
		}

		// 4. Generate a Recovery Key in config-crypto.tid (no current passphrase prompt needed on v2)
		await expect(cpFrame.getByTestId('recovery-current-passphrase')).toHaveCount(0);
		await cpFrame.getByTestId('generate-recovery-key-btn').click();

		const recoveryKit = cpFrame.getByTestId('recovery-key-kit');
		const recoveryValueEl = cpFrame.getByTestId('recovery-key-value');
		await expect(recoveryKit).toBeVisible({ timeout: 30_000 });
		await expect(recoveryValueEl).toBeVisible();

		const recoveryKey = ((await recoveryValueEl.textContent()) ?? '').trim();
		expect(recoveryKey).toMatch(/^[0-9A-HJKMNP-TV-Z-]+$/);
		expect(recoveryKey.replaceAll('-', '').length).toBe(52);

		await expect(cpFrame.getByTestId('crypto-recovery-status')).not.toContainText(
			/not configured/i,
		);

		await cpFrame.getByTestId('dismiss-recovery-key-btn').click();
		await expect(recoveryKit).toBeHidden();

		// 5. Unlock on a fresh browser context using the Recovery Key
		const recoveryCtx = await browser.newContext();
		try {
			const recoveryPage = await recoveryCtx.newPage();
			const recoveryTicket = await wiki.mintPairingTicket();
			await recoveryPage.goto(
				`${wiki.url}#token=${encodeURIComponent(wiki.token)}&ticket=${encodeURIComponent(recoveryTicket)}`,
				{ waitUntil: 'domcontentloaded' },
			);

			const toggleBtn = recoveryPage.getByTestId('unlock-use-recovery-key-toggle');
			await expect(toggleBtn).toBeVisible();
			await toggleBtn.click();

			const recoveryInput = recoveryPage.getByTestId('unlock-recovery-key-input');
			await expect(recoveryInput).toBeVisible();
			await expect(recoveryInput).toBeEnabled();
			await recoveryInput.fill(recoveryKey);

			const submitBtn = recoveryPage.locator('.tiddlypwa-form button[type="submit"]');
			await expect(submitBtn).toBeEnabled();
			await submitBtn.click();

			await waitForWikiReady(recoveryPage, { timeout: 30_000 });
			expect(await waitForSyncIdle(recoveryPage)).toBe('synced');

			await expect
				.poll(async () => (await getTiddler(recoveryPage, authoredTitle))?.text)
				.toBe(authoredText);
			expect((await getTiddler(recoveryPage, authoredTitle))?.tags).toEqual([
				'CryptoTest',
				'Lifecycle',
			]);
		} finally {
			await recoveryCtx.close();
		}

		// 6. Run online SQLite backup against the live DB
		const backupPath = path.join(server.tempDir, 'live-backup.db');
		await runDenoCommand([
			'run',
			'--allow-read',
			'--allow-write',
			'--allow-env',
			'server/run.ts',
			'backup',
			'--db',
			server.dbPath,
			'--out',
			backupPath,
		]);

		const backupStat = await stat(backupPath);
		expect(backupStat.size).toBeGreaterThan(0);

		// 7. Run offline emergency decryptor (passphrase + recovery key, json + tid) against backup
		const jsonPassPath = path.join(server.tempDir, 'export-passphrase.json');
		await runDenoCommand(
			[
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				'scripts/decrypt_backup.ts',
				'--db',
				backupPath,
				'--wiki',
				wiki.token,
				'--format',
				'json',
				'--out',
				jsonPassPath,
			],
			{ TIDDLYPWA_PASSPHRASE: newPassphrase },
		);

		const passJsonTiddlers = JSON.parse(
			await readFile(jsonPassPath, 'utf8'),
		) as ExportedTiddler[];
		const passMatch = passJsonTiddlers.find((t) => t.title === authoredTitle);
		expect(passMatch).toBeDefined();
		expect(passMatch?.text).toBe(authoredText);

		const jsonRecoveryPath = path.join(server.tempDir, 'export-recovery.json');
		await runDenoCommand(
			[
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				'scripts/decrypt_backup.ts',
				'--db',
				backupPath,
				'--wiki',
				wiki.token,
				'--format',
				'json',
				'--out',
				jsonRecoveryPath,
				'--recovery-key',
			],
			{ TIDDLYPWA_RECOVERY_KEY: recoveryKey },
		);

		const recJsonTiddlers = JSON.parse(
			await readFile(jsonRecoveryPath, 'utf8'),
		) as ExportedTiddler[];
		const recMatch = recJsonTiddlers.find((t) => t.title === authoredTitle);
		expect(recMatch).toBeDefined();
		expect(recMatch?.text).toBe(authoredText);

		const tidPassDir = path.join(server.tempDir, 'export-passphrase-tid');
		await runDenoCommand(
			[
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				'scripts/decrypt_backup.ts',
				'--db',
				backupPath,
				'--wiki',
				wiki.token,
				'--format',
				'tid',
				'--out',
				tidPassDir,
			],
			{ TIDDLYPWA_PASSPHRASE: newPassphrase },
		);

		const passTidContent = await findTidFileContainingTitle(tidPassDir, authoredTitle);
		expect(passTidContent).not.toBeNull();
		expect(passTidContent).toContain(authoredText);

		const tidRecoveryDir = path.join(server.tempDir, 'export-recovery-tid');
		await runDenoCommand(
			[
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				'scripts/decrypt_backup.ts',
				'--db',
				backupPath,
				'--wiki',
				wiki.token,
				'--format',
				'tid',
				'--out',
				tidRecoveryDir,
				'--recovery-key',
			],
			{ TIDDLYPWA_RECOVERY_KEY: recoveryKey },
		);

		const recTidContent = await findTidFileContainingTitle(tidRecoveryDir, authoredTitle);
		expect(recTidContent).not.toBeNull();
		expect(recTidContent).toContain(authoredText);
	});
});

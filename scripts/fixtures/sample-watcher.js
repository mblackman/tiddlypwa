// Reference pwa-watcher module for offline local testing with `deno task test:watcher`.
// Evaluates watched tiddlers for overdue `due-date` fields or numeric `threshold` breaches,
// persists deduplication state via host.getState/host.setState, and emits actionable notifications.

export async function evaluate(items, host) {
	const stateNow = await host.getState('now');
	const nowIso = typeof stateNow === 'string' && stateNow.trim() ? stateNow.trim() : new Date().toISOString();
	const nowMs = Date.parse(nowIso);

	const prevRunCount = Number((await host.getState('runCount')) || 0);
	const notifiedRaw = await host.getState('notified');
	const notified = notifiedRaw && typeof notifiedRaw === 'object' && !Array.isArray(notifiedRaw)
		? { ...notifiedRaw }
		: {};

	await host.setState('runCount', prevRunCount + 1);
	await host.setState('lastEvaluatedAt', nowIso);

	if (!Array.isArray(items) || items.length === 0) {
		return [];
	}

	const results = [];

	for (const item of items) {
		if (!item || typeof item !== 'object') continue;
		const title = String(item.title || '');
		const fields = item.fields && typeof item.fields === 'object' ? item.fields : {};
		if (!title) continue;
		if (String(fields.status || '').toLowerCase() === 'done') continue;

		const dueRaw = String(fields['due-date'] || fields.due || '').trim();
		const dueMs = dueRaw ? Date.parse(dueRaw) : NaN;
		const isDue = Number.isFinite(dueMs) && Number.isFinite(nowMs) && dueMs <= nowMs;

		const thresholdRaw = fields.threshold;
		const valueRaw = fields['current-value'] ?? fields.value;
		const thresholdNum = thresholdRaw !== undefined && thresholdRaw !== '' ? Number(thresholdRaw) : NaN;
		const valueNum = valueRaw !== undefined && valueRaw !== '' ? Number(valueRaw) : NaN;
		const isThresholdBreached = Number.isFinite(thresholdNum) && Number.isFinite(valueNum) && valueNum >= thresholdNum;

		if (!isDue && !isThresholdBreached) continue;

		const reasonKey = isDue ? `due:${dueRaw}` : `threshold:${valueNum}>=${thresholdNum}`;
		if (notified[title] === reasonKey) continue;
		notified[title] = reasonKey;

		const body = isDue
			? `Item "${title}" was due at ${dueRaw}.`
			: `Item "${title}" reached ${valueNum} (threshold ${thresholdNum}).`;

		results.push({
			itemTitle: title,
			notify: {
				title: isDue ? `Due: ${title}` : `Threshold Alert: ${title}`,
				body,
				tag: `sample-watcher-${title}`,
				navigateTo: title,
				actions: [
					{ action: 'mark-done', title: 'Mark Done' },
				],
				data: {
					tiddlerTitle: title,
					reason: isDue ? 'due' : 'threshold',
				},
			},
			patchTarget: {
				title,
				fields: {
					'last-alerted': nowIso,
				},
			},
			actionPatches: {
				'mark-done': {
					patchTarget: {
						title,
						fields: {
							status: 'done',
							'completed-at': nowIso,
						},
					},
					navigateTo: title,
				},
			},
		});
	}

	await host.setState('notified', notified);
	return results;
}

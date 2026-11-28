import * as argon from 'argon2ian';

interface ArgonVerifyRequest {
	pw: Uint8Array;
	salt: Uint8Array;
	hash: Uint8Array;
}

interface WorkerSelf {
	onmessage: ((e: MessageEvent<ArgonVerifyRequest>) => void) | null;
	postMessage(message: { ok: boolean } | { ready: true }): void;
}

const workerSelf = self as unknown as WorkerSelf;

workerSelf.onmessage = (e: MessageEvent<ArgonVerifyRequest>) => {
	try {
		const ok = argon.verify(e.data.pw, e.data.salt, e.data.hash);
		workerSelf.postMessage({ ok });
	} catch (_err) {
		workerSelf.postMessage({ ok: false });
	}
};

workerSelf.postMessage({ ready: true });

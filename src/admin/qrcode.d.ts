declare module '*qrcode.js' {
	export const QRErrorCorrectLevel: { L: number; M: number; Q: number; H: number };
	export class QRCode {
		constructor(typeNumber: number, errorCorrectLevel: number);
		addData(data: string): void;
		make(): void;
		getModuleCount(): number;
		isDark(row: number, col: number): boolean;
	}
	export function generateQRCodeSvg(text: string, options?: { margin?: number; ecLevel?: string }): string;
}

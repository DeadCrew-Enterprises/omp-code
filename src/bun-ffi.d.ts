// Minimal Bun FFI declarations for the local @deadcrew/omp-session-core fork. The extension
// compiles with Node types; Bun's runtime provides these modules when the hook is bundled.
declare const Bun: { main?: string; resolveSync(specifier: string, parent?: string): string };

declare module "bun:ffi" {
	export const FFIType: {
		ptr: number;
		i32: number;
		u32: number;
	};
	export function dlopen(path: string, symbols: Record<string, unknown>): { symbols: Record<string, (...args: unknown[]) => any>; close(): void };
}

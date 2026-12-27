const MB = 1024 * 1024;

/** `839 MB`, `4.2 MB`, `1.31 GB`, `12 KB`. */
export function formatBytes(bytes: number): string {
	if (bytes >= 1000 * MB) return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
	if (bytes >= 10 * MB) return `${Math.round(bytes / MB)} MB`;
	if (bytes >= MB / 10) return `${(bytes / MB).toFixed(1)} MB`;
	return `${Math.ceil(bytes / 1024)} KB`;
}

/** `1M`, `650K`, `820`. */
export function formatTokens(tokens: number): string {
	if (tokens >= 999_500) return `${Number((tokens / 1e6).toFixed(tokens >= 10e6 ? 0 : 1))}M`;
	if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
	return String(Math.round(tokens));
}

export function plural(n: number, one: string, many = `${one}s`): string {
	return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

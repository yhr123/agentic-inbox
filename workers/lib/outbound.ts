// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Large-attachment handling.
 *
 * [LOCAL] Email Service caps a message at 25 MiB including attachments, and the
 * `send_email` binding takes attachments as base64 strings (which inflates the
 * payload by ~33% in memory). Rather than letting the platform reject the
 * message — or the Worker run out of memory — anything above the configured
 * budget is uploaded to R2 and replaced with a signed, expiring link.
 *
 * Links are authenticated with an HMAC over `<key>|<expiry>` so the download
 * route never needs to look anything up before touching R2.
 */
import type { MailboxConfig } from "./config";
import type { OutgoingAttachment } from "./mime";

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

export async function signDownload(
	key: string,
	expiresAt: number,
	secret: string,
): Promise<string> {
	const signature = await crypto.subtle.sign(
		"HMAC",
		await hmacKey(secret),
		encoder.encode(`${key}|${expiresAt}`),
	);
	return base64UrlEncode(new Uint8Array(signature));
}

export async function verifyDownload(
	key: string,
	expiresAt: number,
	signature: string,
	secret: string,
): Promise<boolean> {
	if (!Number.isFinite(expiresAt) || expiresAt * 1000 < Date.now()) return false;
	const expected = await signDownload(key, expiresAt, secret);
	// Constant-time-ish comparison; lengths are fixed by HMAC-SHA256.
	if (expected.length !== signature.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i += 1) {
		diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
	}
	return diff === 0;
}

/** Approximate decoded size of a base64 string. */
export function base64Size(content: string): number {
	const clean = content.replace(/\s+/g, "");
	const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export interface ExternalizedAttachments {
	attachments: OutgoingAttachment[];
	links: Array<{ filename: string; url: string; size: number }>;
	externalized: boolean;
	totalBytes: number;
}

function decodeBase64(content: string): Uint8Array {
	const binary = atob(content.replace(/\s+/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/**
 * If the aggregate attachment size exceeds `maxBytes`, store every attachment
 * in R2 and return expiring links instead of inline data.
 */
export async function externalizeAttachments(
	env: { BUCKET: R2Bucket },
	cfg: MailboxConfig,
	messageId: string,
	attachments: readonly OutgoingAttachment[] | undefined,
	origin: string,
	ttlSeconds = 7 * 24 * 60 * 60,
): Promise<ExternalizedAttachments> {
	const list = attachments ?? [];
	const totalBytes = list.reduce((sum, item) => sum + base64Size(item.content), 0);
	if (list.length === 0 || totalBytes <= cfg.maxAttachmentBytes) {
		return { attachments: [...list], links: [], externalized: false, totalBytes };
	}

	const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
	const links: Array<{ filename: string; url: string; size: number }> = [];

	for (const attachment of list) {
		const safeName = attachment.filename.replace(/[^\w.\-]+/g, "_") || "attachment";
		const key = `outbound/${messageId}/${crypto.randomUUID()}/${safeName}`;
		await env.BUCKET.put(key, decodeBase64(attachment.content), {
			httpMetadata: { contentType: attachment.type || "application/octet-stream" },
		});
		const signature = await signDownload(key, expiresAt, cfg.downloadSecret);
		const url = `${origin.replace(/\/+$/, "")}/api/v1/public/outbound/${encodeURIComponent(key)}?exp=${expiresAt}&sig=${signature}`;
		links.push({ filename: attachment.filename, url, size: base64Size(attachment.content) });
	}

	return { attachments: [], links, externalized: true, totalBytes };
}

/** Human-readable replacement for an attachment list. */
export function renderLinkNotice(links: Array<{ filename: string; url: string; size: number }>): {
	text: string;
	html: string;
} {
	const lines = links.map(
		(link) =>
			`- ${link.filename} (${Math.round(link.size / 1024)} KB): ${link.url}`,
	);
	const text = `\n\n---\nAttachments were too large to send by email. Download them here (link expires in 7 days):\n${lines.join("\n")}\n`;

	const items = links
		.map(
			(link) =>
				`<li><a href="${link.url}">${link.filename}</a> <span style="color:#666">(${Math.round(link.size / 1024)} KB)</span></li>`,
		)
		.join("");
	const html = `<hr><p><strong>Attachments were too large to send by email.</strong> These links expire in 7 days:</p><ul>${items}</ul>`;

	return { text, html };
}

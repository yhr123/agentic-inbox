// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Minimal RFC 5322 / MIME writer.
 *
 * [LOCAL] Needed because the Cloudflare `send_email` binding accepts a
 * structured object, while SES needs a complete RFC822 document. Writing it
 * here (instead of pulling a dependency) keeps the SES path testable with
 * plain unit tests and avoids another package to keep in sync with upstream.
 *
 * Everything is emitted as 7-bit ASCII: non-ASCII headers become RFC 2047
 * encoded-words and bodies are base64, which is the safest choice for a
 * message that will be re-parsed by arbitrary MTAs.
 */

export interface OutgoingAttachment {
	filename: string;
	type: string;
	/** base64 (standard alphabet, no data: prefix) */
	content: string;
	contentId?: string;
	disposition?: "attachment" | "inline";
}

export interface OutgoingMessage {
	from: string | { email: string; name?: string };
	to: readonly string[];
	cc?: readonly string[];
	bcc?: readonly string[];
	subject: string;
	text?: string;
	html?: string;
	attachments?: readonly OutgoingAttachment[];
	messageId?: string;
	inReplyTo?: string | null;
	references?: readonly string[];
	replyTo?: string | null;
	date?: Date;
}

const CRLF = "\r\n";

function isAscii(value: string): boolean {
	// eslint-disable-next-line no-control-regex
	return /^[\x00-\x7F]*$/.test(value);
}

function base64EncodeUtf8(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** RFC 2047 encoded-word, used only when the value is not pure ASCII. */
export function encodeHeaderValue(value: string): string {
	if (isAscii(value)) return value;
	return `=?UTF-8?B?${base64EncodeUtf8(value)}?=`;
}

function formatAddress(address: string | { email: string; name?: string }): string {
	if (typeof address === "string") return address;
	const name = address.name?.trim();
	if (!name) return address.email;
	const encoded = encodeHeaderValue(name);
	return isAscii(name)
		? `"${name.replace(/(["\\])/g, "\\$1")}" <${address.email}>`
		: `${encoded} <${address.email}>`;
}

export function formatRfc5322Date(date: Date): string {
	return date.toUTCString().replace(/GMT$/, "+0000");
}

/** Wrap base64 at 76 columns as required by RFC 2045. */
export function wrapBase64(input: string): string {
	const clean = input.replace(/\s+/g, "");
	const lines: string[] = [];
	for (let i = 0; i < clean.length; i += 76) lines.push(clean.slice(i, i + 76));
	return lines.join(CRLF);
}

function randomToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(12));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bodyPart(contentType: string, body: string, encoding: "base64" | "7bit"): string[] {
	const lines = [
		`Content-Type: ${contentType}`,
		`Content-Transfer-Encoding: ${encoding}`,
		"",
	];
	if (encoding === "base64") {
		lines.push(wrapBase64(base64EncodeUtf8(body)));
	} else {
		lines.push(body.replace(/\r?\n/g, CRLF));
	}
	return lines;
}

export function buildMimeMessage(message: OutgoingMessage): string {
	const date = message.date ?? new Date();
	const fromAddress =
		typeof message.from === "string" ? message.from : message.from.email;
	const domain = fromAddress.split("@").pop() ?? "localhost";
	const messageId = message.messageId ?? `<${crypto.randomUUID()}@${domain}>`;

	const headers: string[] = [
		`From: ${formatAddress(message.from)}`,
		`To: ${message.to.map(formatAddress).join(", ")}`,
	];
	if (message.cc?.length) headers.push(`Cc: ${message.cc.map(formatAddress).join(", ")}`);
	// Bcc is intentionally omitted from the header block: it is conveyed to the
	// MTA through the envelope only, which is what SES does with Destination.
	headers.push(`Subject: ${encodeHeaderValue(message.subject)}`);
	headers.push(`Date: ${formatRfc5322Date(date)}`);
	headers.push(`Message-ID: ${messageId}`);
	headers.push("MIME-Version: 1.0");
	if (message.replyTo) headers.push(`Reply-To: ${message.replyTo}`);
	if (message.inReplyTo) headers.push(`In-Reply-To: ${message.inReplyTo}`);
	if (message.references?.length) {
		headers.push(`References: ${message.references.join(" ")}`);
	}

	const attachments = message.attachments ?? [];
	const hasText = typeof message.text === "string" && message.text.length > 0;
	const hasHtml = typeof message.html === "string" && message.html.length > 0;
	const bodyParts: string[] = [];

	if (hasText && hasHtml) {
		const boundary = `----=_Alt_${randomToken()}`;
		bodyParts.push(
			`Content-Type: multipart/alternative; boundary="${boundary}"`,
			"",
			`--${boundary}`,
			...bodyPart("text/plain; charset=UTF-8", message.text as string, "base64"),
			"",
			`--${boundary}`,
			...bodyPart("text/html; charset=UTF-8", message.html as string, "base64"),
			"",
			`--${boundary}--`,
		);
	} else if (hasHtml) {
		bodyParts.push(...bodyPart("text/html; charset=UTF-8", message.html as string, "base64"));
	} else if (hasText) {
		bodyParts.push(...bodyPart("text/plain; charset=UTF-8", message.text as string, "base64"));
	} else {
		bodyParts.push(...bodyPart("text/plain; charset=UTF-8", "", "7bit"));
	}

	if (attachments.length === 0) {
		headers.push(`Content-Type: ${bodyParts[0].replace("Content-Type: ", "")}`);
		return [...headers, ...bodyParts.slice(1), ""].join(CRLF);
	}

	const mixedBoundary = `----=_Mix_${randomToken()}`;
	const parts: string[] = [];
	for (const attachment of attachments) {
		const disposition = attachment.disposition ?? "attachment";
		const safeName = attachment.filename.replace(/[\r\n"]/g, "_");
		parts.push(
			`--${mixedBoundary}`,
			`Content-Type: ${attachment.type || "application/octet-stream"}; name="${safeName}"`,
			"Content-Transfer-Encoding: base64",
			`Content-Disposition: ${disposition}; filename="${safeName}"`,
		);
		if (attachment.contentId) {
			parts.push(`Content-ID: <${attachment.contentId}>`);
		}
		parts.push("", wrapBase64(attachment.content));
	}

	const hasAlt = hasText && hasHtml;
	if (hasAlt) {
		// Re-emit the alternative block as a nested part of the mixed container.
		const altBoundary = `----=_Alt_${randomToken()}`;
		parts.unshift(
			`--${mixedBoundary}`,
			`Content-Type: multipart/alternative; boundary="${altBoundary}"`,
			"",
			`--${altBoundary}`,
			...bodyPart("text/plain; charset=UTF-8", message.text as string, "base64"),
			"",
			`--${altBoundary}`,
			...bodyPart("text/html; charset=UTF-8", message.html as string, "base64"),
			"",
			`--${altBoundary}--`,
			"",
		);
	} else {
		const single = hasHtml
			? bodyPart("text/html; charset=UTF-8", message.html as string, "base64")
			: bodyPart("text/plain; charset=UTF-8", message.text ?? "", "base64");
		parts.unshift(`--${mixedBoundary}`, ...single, "");
	}

	headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
	return [...headers, "", ...parts, `--${mixedBoundary}--`, ""].join(CRLF);
}

/** base64 of the UTF-8 bytes of a MIME document, for SES `Content.Raw.Data`. */
export function mimeToBase64(mime: string): string {
	return base64EncodeUtf8(mime);
}

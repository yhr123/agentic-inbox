// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Outbound delivery.
 *
 * [LOCAL] Upstream always sends through the `send_email` binding. This version
 * keeps that path as the default and adds an SES (SigV4) path plus a fallback,
 * so the mailbox can keep working if either provider is unavailable or if the
 * account is still on the Workers Free plan (where Cloudflare only delivers to
 * verified destination addresses).
 */
import type { Env } from "./types";
import { mailboxConfig, sesConfigured, type MailboxConfig, type SendProvider } from "./lib/config";
import { buildMimeMessage, type OutgoingAttachment } from "./lib/mime";
import { sendRawViaSes } from "./lib/ses";
import { externalizeAttachments, renderLinkNotice } from "./lib/outbound";

export interface SendEmailParams {
	to: string | string[];
	from: string | { email: string; name: string };
	subject: string;
	html?: string;
	text?: string;
	cc?: string | string[];
	bcc?: string | string[];
	replyTo?: string | { email: string; name: string };
	attachments?: OutgoingAttachment[];
	headers?: Record<string, string>;
	/** Used for R2 keys and signed links; without it large attachments stay inline. */
	messageId?: string;
	/** Absolute origin of the webmail, e.g. https://mail.example.com */
	origin?: string;
}

export interface SendResult {
	messageId: string;
	provider: SendProvider;
	externalizedAttachments?: boolean;
}

function asArray(value: string | string[] | undefined): string[] {
	if (!value) return [];
	return Array.isArray(value) ? value : [value];
}

function addressOf(value: string | { email: string; name: string }): string {
	return typeof value === "string" ? value : value.email;
}

/**
 * Send an email using the Cloudflare Email Service binding.
 *
 * Kept for compatibility with upstream call sites; prefer `sendVia`.
 */
export async function sendEmail(
	binding: SendEmail,
	params: SendEmailParams,
): Promise<{ messageId: string }> {
	const message: Record<string, unknown> = {
		to: params.to,
		from: params.from,
		subject: params.subject,
	};

	if (params.html) message.html = params.html;
	if (params.text) message.text = params.text;
	if (params.cc) message.cc = params.cc;
	if (params.bcc) message.bcc = params.bcc;
	if (params.replyTo) message.replyTo = params.replyTo;
	if (params.headers && Object.keys(params.headers).length > 0) {
		message.headers = params.headers;
	}

	if (params.attachments && params.attachments.length > 0) {
		message.attachments = params.attachments.map((att) => ({
			content: att.content,
			filename: att.filename,
			type: att.type,
			disposition: att.disposition ?? "attachment",
			...(att.contentId ? { contentId: att.contentId } : {}),
		}));
	}

	// Miniflare's local `send_email` implementation writes the message to disk and
	// returns nothing, so `result` can be undefined. Production returns a
	// messageId; treat the local case as success instead of throwing.
	const result = (await binding.send(message as never)) as
		| { messageId?: string }
		| undefined;
	return { messageId: result?.messageId ?? "" };
}

async function sendWithSes(cfg: MailboxConfig, params: SendEmailParams): Promise<SendResult> {
	const raw = buildMimeMessage({
		from: params.from,
		to: asArray(params.to),
		cc: asArray(params.cc),
		bcc: asArray(params.bcc),
		subject: params.subject,
		text: params.text,
		html: params.html,
		attachments: params.attachments,
		replyTo: typeof params.replyTo === "string" ? params.replyTo : params.replyTo?.email,
		messageId: params.headers?.["Message-ID"],
		inReplyTo: params.headers?.["In-Reply-To"],
		references: params.headers?.References?.split(/\s+/).filter(Boolean),
	});

	const result = await sendRawViaSes(cfg, {
		raw,
		from: addressOf(params.from),
		to: asArray(params.to),
		cc: asArray(params.cc),
		bcc: asArray(params.bcc),
	});

	return { messageId: result.messageId, provider: "ses" };
}

/**
 * Deliver a message, honouring EMAIL_PROVIDER / EMAIL_FALLBACK_PROVIDER.
 *
 * Attachments above MAX_ATTACHMENT_BYTES are moved to R2 first and replaced
 * with expiring links, so the 25 MiB message limit is never hit by accident.
 */
export async function sendVia(env: Env, params: SendEmailParams): Promise<SendResult> {
	const cfg = mailboxConfig(env);
	let outgoing: SendEmailParams = { ...params };
	let externalized = false;

	const origin = params.origin ?? cfg.publicBaseUrl;
	if (params.attachments?.length && origin) {
		const result = await externalizeAttachments(
			env,
			cfg,
			params.messageId ?? crypto.randomUUID(),
			params.attachments,
			origin,
		);
		if (result.externalized) {
			const notice = renderLinkNotice(result.links);
			outgoing = {
				...params,
				attachments: [],
				text: `${params.text ?? ""}${notice.text}`,
				html: params.html ? `${params.html}${notice.html}` : undefined,
			};
			externalized = true;
		}
	}

	const primary: SendProvider =
		cfg.provider === "ses" && !sesConfigured(cfg) ? "cloudflare" : cfg.provider;
	const candidates: SendProvider[] = [primary];
	if (cfg.fallbackProvider && cfg.fallbackProvider !== primary) {
		candidates.push(cfg.fallbackProvider);
	}
	// A failed SES send should still reach the recipient while Cloudflare is
	// available, and vice versa; only report failure when every candidate fails.
	if (!candidates.includes("cloudflare")) candidates.push("cloudflare");

	let lastError: unknown;
	for (const provider of candidates) {
		try {
			if (provider === "ses") {
				const result = await sendWithSes(cfg, outgoing);
				return { ...result, externalizedAttachments: externalized };
			}
			const result = await sendEmail(env.EMAIL, outgoing);
			return {
				messageId: result.messageId,
				provider: "cloudflare",
				externalizedAttachments: externalized,
			};
		} catch (error) {
			lastError = error;
			console.error(`[sendVia] provider=${provider} failed:`, (error as Error).message);
		}
	}

	throw lastError instanceof Error ? lastError : new Error("All email providers failed");
}

// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Central runtime configuration.
 *
 * [LOCAL] Everything here is optional and read through a loose cast so that
 * adding a knob never requires regenerating `worker-configuration.d.ts`
 * (which would itself create merge conflicts on every upstream sync).
 *
 * Secrets (SES keys) are set with `wrangler secret put`; plain knobs can be
 * set under `vars` in wrangler.jsonc or in the dashboard.
 */
import type { Env } from "../types";

export type SendProvider = "cloudflare" | "ses";
export type SpamAction = "folder" | "inbox";

export interface MailboxConfig {
	/** Score at or above which an inbound message is filed as spam. */
	spamThreshold: number;
	/** "folder" files suspicious mail into Spam; "inbox" disables filtering. */
	spamAction: SpamAction;
	/** Store the untouched RFC822 source of every inbound message in R2. */
	rawArchive: boolean;
	/** Which provider delivers outbound mail. */
	provider: SendProvider;
	/** Fallback provider used when the primary one throws. */
	fallbackProvider: SendProvider | null;
	sesRegion: string;
	/** Override for local emulators (e.g. http://127.0.0.1:4566). */
	sesEndpoint?: string;
	sesAccessKeyId?: string;
	sesSecretAccessKey?: string;
	sesSessionToken?: string;
	sesConfigurationSet?: string;
	/** Attachments above this aggregate size become expiring R2 links. */
	maxAttachmentBytes: number;
	/** Public origin used to build those links (e.g. https://mail.example.com). */
	publicBaseUrl?: string;
	/** HMAC key for signed download links. Falls back to a dev-only constant. */
	downloadSecret: string;
	/** Hard caps for the mbox export endpoint. */
	exportMaxMessages: number;
}

const MIB = 1024 * 1024;

function str(raw: Record<string, unknown>, key: string): string | undefined {
	const v = raw[key];
	if (typeof v !== "string") return undefined;
	const trimmed = v.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function num(raw: Record<string, unknown>, key: string, fallback: number): number {
	const v = raw[key];
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "") {
		const parsed = Number(v);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

export function mailboxConfig(env: Env): MailboxConfig {
	const raw = env as unknown as Record<string, unknown>;

	const provider = (str(raw, "EMAIL_PROVIDER") ?? "cloudflare").toLowerCase();
	const fallback = (str(raw, "EMAIL_FALLBACK_PROVIDER") ?? "").toLowerCase();

	return {
		spamThreshold: Math.min(Math.max(num(raw, "SPAM_THRESHOLD", 0.5), 0), 1),
		spamAction: str(raw, "SPAM_ACTION") === "inbox" ? "inbox" : "folder",
		rawArchive: str(raw, "RAW_ARCHIVE") !== "false",
		provider: provider === "ses" ? "ses" : "cloudflare",
		fallbackProvider:
			fallback === "ses" ? "ses" : fallback === "cloudflare" ? "cloudflare" : null,
		sesRegion: str(raw, "SES_REGION") ?? "us-east-1",
		sesEndpoint: str(raw, "SES_ENDPOINT"),
		sesAccessKeyId: str(raw, "SES_ACCESS_KEY_ID"),
		sesSecretAccessKey: str(raw, "SES_SECRET_ACCESS_KEY"),
		sesSessionToken: str(raw, "SES_SESSION_TOKEN"),
		sesConfigurationSet: str(raw, "SES_CONFIGURATION_SET"),
		maxAttachmentBytes: num(raw, "MAX_ATTACHMENT_BYTES", 20 * MIB),
		publicBaseUrl: str(raw, "PUBLIC_BASE_URL"),
		downloadSecret:
			str(raw, "DOWNLOAD_SECRET") ?? "insecure-dev-download-secret-change-me",
		exportMaxMessages: Math.min(Math.max(num(raw, "EXPORT_MAX_MESSAGES", 5000), 1), 50000),
	};
}

/** True when SES has enough credentials to be called. */
export function sesConfigured(cfg: MailboxConfig): boolean {
	return Boolean(cfg.sesAccessKeyId && cfg.sesSecretAccessKey);
}

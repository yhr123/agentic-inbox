// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * [LOCAL] Mailbox settings helpers.
 *
 * Settings live in R2 at `mailboxes/<address>.json` (upstream convention). This
 * module only adds `spamAllowlist`, which the inbound triage consults so a
 * "not spam" click survives future messages from the same sender.
 */

export interface MailboxSettings {
	fromName?: string;
	forwarding?: { enabled?: boolean; email?: string };
	signature?: { enabled?: boolean; text?: string };
	autoReply?: { enabled?: boolean; subject?: string; message?: string };
	/** Addresses (or bare domains) whose mail always goes to the inbox. */
	spamAllowlist?: string[];
	[key: string]: unknown;
}

export function settingsKey(mailboxId: string): string {
	return `mailboxes/${mailboxId.toLowerCase()}.json`;
}

export async function readMailboxSettings(
	bucket: R2Bucket,
	mailboxId: string,
): Promise<MailboxSettings> {
	const object = await bucket.get(settingsKey(mailboxId));
	if (!object) return {};
	try {
		return (await object.json()) as MailboxSettings;
	} catch {
		return {};
	}
}

export async function writeMailboxSettings(
	bucket: R2Bucket,
	mailboxId: string,
	settings: MailboxSettings,
): Promise<void> {
	await bucket.put(settingsKey(mailboxId), JSON.stringify(settings));
}

/**
 * Persist `sender` (address or domain) in the mailbox allowlist.
 * Idempotent; keeps the list bounded to the 200 most recent entries.
 */
export async function allowlistSender(
	bucket: R2Bucket,
	mailboxId: string,
	sender: string,
): Promise<string[]> {
	const entry = sender.trim().toLowerCase();
	if (!entry) return [];

	const settings = await readMailboxSettings(bucket, mailboxId);
	const current = Array.isArray(settings.spamAllowlist) ? settings.spamAllowlist : [];
	const next = [entry, ...current.filter((item) => item !== entry)].slice(0, 200);
	await writeMailboxSettings(bucket, mailboxId, { ...settings, spamAllowlist: next });
	return next;
}

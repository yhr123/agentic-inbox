import { describe, expect, it } from "vitest";
import { receiveEmail } from "../../workers/index";
import { Folders } from "../../shared/folders";
import type { Env } from "../../workers/types";

/**
 * End-to-end coverage of the inbound path.
 *
 * `receiveEmail()` is the only place where a message becomes a row, an R2
 * object and a spam decision, so it is worth exercising for real rather than
 * trusting the unit pieces separately. Miniflare cannot fire the `email()`
 * trigger, so the environment is faked at exactly the three seams the handler
 * touches: R2, the mailbox Durable Object stub, and the agent stub.
 */

interface Captured {
	folder: string;
	email: Record<string, unknown>;
	attachments: unknown[];
}

function makeEnv(options: { allowlist?: string[]; threshold?: string } = {}) {
	const objects = new Map<string, string | Uint8Array>();
	const captured: Captured[] = [];

	const BUCKET = {
		head: async (key: string) => (objects.has(key) ? {} : null),
		put: async (key: string, value: string | Uint8Array) => {
			objects.set(key, value);
			return {};
		},
		get: async (key: string) => {
			if (!objects.has(key)) return null;
			const value = objects.get(key) as string;
			return {
				json: async () => JSON.parse(value),
				text: async () => value,
			};
		},
		delete: async (keys: string | string[]) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
		},
	};

	const stub = {
		findThreadBySubject: async () => null,
		createEmail: async (folder: string, email: Record<string, unknown>, attachments: unknown[]) => {
			captured.push({ folder, email, attachments });
		},
	};

	const env = {
		DOMAINS: "example.com",
		EMAIL_ADDRESSES: [],
		BUCKET,
		MAILBOX: { idFromName: (name: string) => name, get: () => stub },
		EMAIL_AGENT: {
			idFromName: (name: string) => name,
			get: () => ({ fetch: async () => new Response("ok") }),
		},
		SPAM_THRESHOLD: options.threshold ?? "0.5",
		SPAM_ACTION: "folder",
		RAW_ARCHIVE: "true",
	} as unknown as Env;

	// The mailbox settings object must exist, otherwise receiveEmail drops the
	// message as "mailbox does not exist".
	objects.set(
		"mailboxes/me@example.com.json",
		JSON.stringify({ fromName: "Me", spamAllowlist: options.allowlist ?? [] }),
	);

	return { env, objects, captured };
}

function makeEvent(raw: string) {
	const bytes = new TextEncoder().encode(raw);
	return {
		event: {
			raw: new Response(bytes).body as ReadableStream,
			rawSize: bytes.byteLength,
		},
	};
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const AUTHENTIC_MAIL = [
	"From: Alice <alice@example.org>",
	"To: me@example.com",
	"Subject: Lunch on Friday?",
	"Date: Mon, 24 Nov 2025 10:30:00 +0000",
	"Message-ID: <abc123@example.org>",
	"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
	"MIME-Version: 1.0",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Sure, noon works.",
	"",
].join("\r\n");

const SPAMMY_MAIL = [
	"From: Winner <promo@cheap-stuff.top>",
	"To: me@example.com",
	"Subject: Claim your prize now",
	"Authentication-Results: mx.cloudflare.net; spf=fail; dkim=fail; dmarc=fail",
	"MIME-Version: 1.0",
	"Content-Type: text/html; charset=utf-8",
	"",
	"<html><body>" + "<a href='http://x.top/1'>click</a>".repeat(12) + "</body></html>",
	"",
].join("\r\n");

describe("receiveEmail", () => {
	it("files authenticated mail in the inbox and archives the raw source", async () => {
		const { env, objects, captured } = makeEnv();
		const { event } = makeEvent(AUTHENTIC_MAIL);

		await receiveEmail(event, env, ctx);

		expect(captured).toHaveLength(1);
		expect(captured[0].folder).toBe(Folders.INBOX);

		const row = captured[0].email;
		// Date header is preserved, arrival time is kept separately.
		expect(row.date).toBe("2025-11-24T10:30:00.000Z");
		expect(typeof row.received_at).toBe("string");
		expect(row.auth_result).toBe("spf=pass dkim=pass dmarc=pass");
		expect(row.spam_score).toBeLessThan(0.5);

		// Raw MIME is byte-identical to what arrived and keyed by mailbox + id.
		const rawKey = row.raw_key as string;
		expect(rawKey).toBe(`raw/me@example.com/${row.id}.eml`);
		const stored = objects.get(rawKey) as Uint8Array;
		expect(new TextDecoder().decode(stored)).toBe(AUTHENTIC_MAIL);
	});

	it("files unauthenticated spam and still archives it", async () => {
		const { env, objects, captured } = makeEnv();
		const { event } = makeEvent(SPAMMY_MAIL);

		await receiveEmail(event, env, ctx);

		expect(captured[0].folder).toBe(Folders.SPAM);
		const row = captured[0].email;
		expect(Number(row.spam_score)).toBeGreaterThanOrEqual(0.5);
		expect(String(row.spam_reasons)).toContain("dmarc-fail");
		expect(objects.has(row.raw_key as string)).toBe(true);
	});

	it("keeps an allowlisted sender in the inbox despite a bad score", async () => {
		const { env, captured } = makeEnv({ allowlist: ["cheap-stuff.top"] });
		const { event } = makeEvent(SPAMMY_MAIL);

		await receiveEmail(event, env, ctx);

		expect(captured[0].folder).toBe(Folders.INBOX);
		expect(String(captured[0].email.spam_reasons)).toContain("sender-allowlisted");
	});

	it("ignores mail for a mailbox that does not exist", async () => {
		const { env, captured } = makeEnv();
		const { event } = makeEvent(
			AUTHENTIC_MAIL.replace("me@example.com", "ghost@example.com"),
		);

		await receiveEmail(event, env, ctx);

		expect(captured).toHaveLength(0);
	});

	it("skips archival when RAW_ARCHIVE is false", async () => {
		const { env, captured } = makeEnv();
		(env as unknown as Record<string, unknown>).RAW_ARCHIVE = "false";
		const { event } = makeEvent(AUTHENTIC_MAIL);

		await receiveEmail(event, env, ctx);

		expect(captured[0].email.raw_key).toBeNull();
	});
});

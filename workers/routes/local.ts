// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * [LOCAL] Backup / portability routes.
 *
 *  GET /api/v1/mailboxes/:mailboxId/export?folder=inbox   → mboxrd stream
 *  GET /api/v1/public/outbound/:key?exp=&sig=             → signed attachment
 *
 * The export deliberately prefers the archived RFC822 source. Only messages
 * that predate archival (or whose blob was lost) are rebuilt from the database,
 * and a rebuilt message cannot carry its original DKIM signature — which is
 * exactly why archiving exists.
 */
import type { Context } from "hono";
import type { MailboxContext } from "../lib/mailbox";
import { mailboxConfig } from "../lib/config";
import { toMboxEntry } from "../lib/mbox";
import { buildMimeMessage } from "../lib/mime";
import { verifyDownload } from "../lib/outbound";

type AppContext = Context<MailboxContext>;

interface ExportRow {
	id: string;
	folder_id: string;
	subject: string | null;
	sender: string | null;
	recipient: string | null;
	cc: string | null;
	bcc: string | null;
	date: string | null;
	received_at: string | null;
	body: string | null;
	in_reply_to: string | null;
	email_references: string | null;
	thread_id: string | null;
	message_id: string | null;
	raw_headers: string | null;
	raw_key: string | null;
}

function safeDate(value: string | null | undefined): Date {
	if (!value) return new Date(0);
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

/** Rebuild a minimal RFC822 document for messages with no archived source. */
function rebuildRaw(row: ExportRow): string {
	const headers = row.raw_headers
		? (JSON.parse(row.raw_headers) as Array<{ key: string; value: string }>)
		: [];
	const headerMap = new Map(headers.map((h) => [h.key.toLowerCase(), h.value]));

	return buildMimeMessage({
		from: row.sender ?? headerMap.get("from") ?? "unknown@localhost",
		to: (row.recipient ?? "").split(",").map((s) => s.trim()).filter(Boolean),
		cc: row.cc ? row.cc.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
		subject: row.subject ?? "",
		html: row.body ?? "",
		messageId: row.message_id ? `<${row.message_id}>` : undefined,
		inReplyTo: row.in_reply_to ? `<${row.in_reply_to}>` : null,
		references: row.email_references
			? (JSON.parse(row.email_references) as string[]).map((id) => `<${id}>`)
			: undefined,
		date: safeDate(row.date),
	});
}

export async function handleExport(c: AppContext): Promise<Response> {
	const mailboxId = decodeURIComponent(c.req.param("mailboxId") ?? "");
	const folder = c.req.query("folder") || undefined;
	const cfg = mailboxConfig(c.env);
	const stub = c.var.mailboxStub;

	const batchSize = 25;
	let offset = 0;
	let exported = 0;

	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				if (exported >= cfg.exportMaxMessages) {
					controller.close();
					return;
				}

				const rows = (await stub.listEmailsForExport(
					folder,
					batchSize,
					offset,
				)) as unknown as ExportRow[];

				if (rows.length === 0) {
					controller.close();
					return;
				}
				offset += rows.length;

				const parts: string[] = [];
				for (const row of rows) {
					let raw: string | null = null;
					if (row.raw_key) {
						const object = await c.env.BUCKET.get(row.raw_key);
						if (object) raw = await object.text();
					}
					parts.push(
						toMboxEntry({
							raw: raw ?? rebuildRaw(row),
							sender: row.sender ?? "unknown@localhost",
							date: safeDate(row.received_at ?? row.date),
						}),
					);
					exported += 1;
				}

				controller.enqueue(new TextEncoder().encode(parts.join("")));
			} catch (error) {
				controller.error(error);
			}
		},
	});

	const filename = `${mailboxId}${folder ? `-${folder}` : ""}-${new Date()
		.toISOString()
		.slice(0, 10)}.mbox`;

	return new Response(stream, {
		headers: {
			"content-type": "application/mbox; charset=utf-8",
			"content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "_")}"`,
			"cache-control": "no-store",
			"x-export-max-messages": String(cfg.exportMaxMessages),
		},
	});
}

export async function handlePublicOutbound(c: AppContext): Promise<Response> {
	const key = decodeURIComponent(c.req.param("key") ?? "");
	const expiresAt = Number(c.req.query("exp") ?? "0");
	const signature = c.req.query("sig") ?? "";
	const cfg = mailboxConfig(c.env);

	if (!key.startsWith("outbound/")) {
		return c.json({ error: "Not found" }, 404);
	}

	const valid = await verifyDownload(key, expiresAt, signature, cfg.downloadSecret);
	if (!valid) {
		return c.json({ error: "Link expired or signature invalid" }, 403);
	}

	const object = await c.env.BUCKET.get(key);
	if (!object) {
		return c.json({ error: "Not found" }, 404);
	}

	const filename = key.split("/").pop() ?? "attachment";
	const headers = new Headers({
		"content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
		"content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "_")}"`,
		"cache-control": "private, max-age=3600",
	});
	return new Response(object.body, { headers });
}

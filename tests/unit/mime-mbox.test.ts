import { describe, expect, it } from "vitest";
import { buildMimeMessage, mimeToBase64 } from "../../workers/lib/mime";
import { mboxFromLine, mboxrdEscape, toMboxEntry } from "../../workers/lib/mbox";

const base = {
	from: { email: "me@example.com", name: "Me" },
	to: ["you@example.org"],
	subject: "Hello",
	text: "plain body",
};

describe("buildMimeMessage", () => {
	it("emits the headers an MTA needs", () => {
		const mime = buildMimeMessage({ ...base, messageId: "<abc@example.com>" });
		expect(mime).toContain("From: \"Me\" <me@example.com>");
		expect(mime).toContain("To: you@example.org");
		expect(mime).toContain("Message-ID: <abc@example.com>");
		expect(mime).toContain("MIME-Version: 1.0");
		expect(mime).toMatch(/^Date: .* \+0000$/m);
	});

	it("encodes non-ASCII subjects as RFC 2047 encoded-words", () => {
		const mime = buildMimeMessage({ ...base, subject: "會議通知" });
		expect(mime).toMatch(/^Subject: =\?UTF-8\?B\?/m);
	});

	it("never emits bare LF line endings", () => {
		const mime = buildMimeMessage({ ...base, html: "<p>hi</p>" });
		expect(/(?<!\r)\n/.test(mime)).toBe(false);
	});

	it("builds multipart/alternative when both bodies are present", () => {
		const mime = buildMimeMessage({ ...base, html: "<p>hi</p>" });
		expect(mime).toContain("multipart/alternative");
		expect(mime).toContain("text/plain; charset=UTF-8");
		expect(mime).toContain("text/html; charset=UTF-8");
	});

	it("builds multipart/mixed with a base64 attachment", () => {
		const mime = buildMimeMessage({
			...base,
			html: "<p>see attached</p>",
			attachments: [
				{
					filename: "report.pdf",
					type: "application/pdf",
					content: "aGVsbG8=",
					disposition: "attachment",
				},
			],
		});
		expect(mime).toContain("multipart/mixed");
		expect(mime).toContain('filename="report.pdf"');
		expect(mime).toContain("Content-Transfer-Encoding: base64");
		expect(mime).toContain("aGVsbG8=");
	});

	it("carries threading headers", () => {
		const mime = buildMimeMessage({
			...base,
			inReplyTo: "<parent@example.com>",
			references: ["<root@example.com>", "<parent@example.com>"],
		});
		expect(mime).toContain("In-Reply-To: <parent@example.com>");
		expect(mime).toContain(
			"References: <root@example.com> <parent@example.com>",
		);
	});

	it("does not leak Bcc into the header block", () => {
		const mime = buildMimeMessage({ ...base, bcc: ["hidden@example.net"] });
		expect(mime).not.toContain("hidden@example.net");
	});

	it("produces base64 that round-trips to the same document", () => {
		const mime = buildMimeMessage(base);
		const decoded = Buffer.from(mimeToBase64(mime), "base64").toString("utf8");
		expect(decoded).toBe(mime);
	});
});

describe("mboxrd", () => {
	it("escapes body lines that look like a separator", () => {
		expect(mboxrdEscape("From here\n>From there\n")).toBe(
			">From here\n>>From there\n",
		);
	});

	it("builds a From_ line with the sender and a ctime date", () => {
		const line = mboxFromLine("me@example.com", new Date("2026-11-27T09:00:00Z"));
		expect(line.startsWith("From me@example.com ")).toBe(true);
		expect(line).toContain("2026");
	});

	it("wraps a message in a complete entry", () => {
		const entry = toMboxEntry({
			raw: "Subject: hi\r\n\r\nbody\r\n",
			sender: "me@example.com",
			date: new Date("2026-11-27T09:00:00Z"),
		});
		expect(entry.startsWith("From me@example.com ")).toBe(true);
		expect(entry).toContain("Subject: hi");
		expect(entry.endsWith("\n")).toBe(true);
		// Trailing blank line separates entries in an mbox stream.
		expect(entry.endsWith("\n\n")).toBe(true);
	});
});

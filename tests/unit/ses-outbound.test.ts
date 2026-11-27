import { describe, expect, it, vi } from "vitest";
import type { MailboxConfig } from "../../workers/lib/config";
import { sendEmail } from "../../workers/email-sender";
import { buildSesRequestBody, sendRawViaSes } from "../../workers/lib/ses";
import {
	base64Size,
	externalizeAttachments,
	signDownload,
	verifyDownload,
} from "../../workers/lib/outbound";

const cfg: MailboxConfig = {
	spamThreshold: 0.5,
	spamAction: "folder",
	rawArchive: true,
	provider: "ses",
	fallbackProvider: null,
	sesRegion: "us-east-1",
	sesAccessKeyId: "AKIAIOSFODNN7EXAMPLE",
	sesSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
	maxAttachmentBytes: 20 * 1024 * 1024,
	downloadSecret: "test-secret",
	exportMaxMessages: 5000,
};

describe("SES request shape", () => {
	it("matches the v2 SendEmail wire format", () => {
		const body = buildSesRequestBody(
			{
				raw: "From: me@example.com\r\n\r\nhi",
				from: "me@example.com",
				to: ["you@example.org"],
				cc: ["cc@example.org"],
				bcc: ["bcc@example.org"],
			},
			"my-config-set",
		) as Record<string, any>;

		expect(body.FromEmailAddress).toBe("me@example.com");
		expect(body.Destination.ToAddresses).toEqual(["you@example.org"]);
		expect(body.Destination.CcAddresses).toEqual(["cc@example.org"]);
		expect(body.Destination.BccAddresses).toEqual(["bcc@example.org"]);
		expect(body.Content.Raw.Data).toBe(
			Buffer.from("From: me@example.com\r\n\r\nhi", "utf8").toString("base64"),
		);
		expect(body.ConfigurationSetName).toBe("my-config-set");
	});

	it("omits empty recipient arrays", () => {
		const body = buildSesRequestBody({
			raw: "x",
			from: "me@example.com",
			to: ["you@example.org"],
		}) as Record<string, any>;
		expect(body.Destination.CcAddresses).toBeUndefined();
		expect(body.ConfigurationSetName).toBeUndefined();
	});
});

describe("sendRawViaSes", () => {
	it("signs with SigV4 and posts to /v2/email/outbound-emails", async () => {
		const seen: { url: string; auth: string; body: any }[] = [];
		const fakeFetch = vi.fn(async (input: any) => {
			const request = input as Request;
			seen.push({
				url: request.url,
				auth: request.headers.get("authorization") ?? "",
				body: JSON.parse(await request.text()),
			});
			return new Response(JSON.stringify({ MessageId: "ses-123" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const result = await sendRawViaSes(
			cfg,
			{ raw: "MIME", from: "me@example.com", to: ["you@example.org"] },
			fakeFetch as unknown as typeof fetch,
		);

		expect(result).toEqual({ messageId: "ses-123", provider: "ses" });
		expect(seen).toHaveLength(1);
		expect(seen[0].url).toBe(
			"https://email.us-east-1.amazonaws.com/v2/email/outbound-emails",
		);
		expect(seen[0].auth).toContain("AWS4-HMAC-SHA256");
		expect(seen[0].auth).toContain("Credential=AKIAIOSFODNN7EXAMPLE/");
		expect(seen[0].auth).toContain("/us-east-1/ses/aws4_request");
		expect(seen[0].auth).toContain("SignedHeaders=");
		expect(seen[0].body.Content.Raw.Data).toBe(
			Buffer.from("MIME", "utf8").toString("base64"),
		);
	});

	it("honours SES_ENDPOINT for local emulators", async () => {
		const seen: string[] = [];
		const fakeFetch = vi.fn(async (input: any) => {
			seen.push((input as Request).url);
			return new Response(JSON.stringify({ MessageId: "m" }), { status: 200 });
		});

		await sendRawViaSes(
			{ ...cfg, sesEndpoint: "http://127.0.0.1:4566" },
			{ raw: "MIME", from: "me@example.com", to: ["you@example.org"] },
			fakeFetch as unknown as typeof fetch,
		);
		expect(seen[0]).toBe("http://127.0.0.1:4566/v2/email/outbound-emails");
	});

	it("surfaces the SES error body when the API rejects the message", async () => {
		const fakeFetch = vi.fn(
			async () =>
				new Response('{"message":"Email address is not verified."}', {
					status: 400,
				}),
		);
		await expect(
			sendRawViaSes(
				cfg,
				{ raw: "MIME", from: "me@example.com", to: ["you@example.org"] },
				fakeFetch as unknown as typeof fetch,
			),
		).rejects.toThrow(/SES rejected the message \(400\)/);
	});

	it("refuses to run without credentials", async () => {
		await expect(
			sendRawViaSes(
				{ ...cfg, sesAccessKeyId: undefined },
				{ raw: "MIME", from: "me@example.com", to: ["you@example.org"] },
			),
		).rejects.toThrow(/credentials are not configured/);
	});
});

describe("signed download links", () => {
	it("computes the decoded size of base64 payloads", () => {
		expect(base64Size("aGVsbG8=")).toBe(5);
		expect(base64Size("")).toBe(0);
	});

	it("verifies a signature it produced", async () => {
		const exp = Math.floor(Date.now() / 1000) + 60;
		const sig = await signDownload("outbound/a/b.pdf", exp, "secret");
		expect(await verifyDownload("outbound/a/b.pdf", exp, sig, "secret")).toBe(true);
	});

	it("rejects a tampered key, wrong secret or expired link", async () => {
		const exp = Math.floor(Date.now() / 1000) + 60;
		const sig = await signDownload("outbound/a/b.pdf", exp, "secret");
		expect(await verifyDownload("outbound/a/c.pdf", exp, sig, "secret")).toBe(false);
		expect(await verifyDownload("outbound/a/b.pdf", exp, sig, "other")).toBe(false);
		expect(
			await verifyDownload("outbound/a/b.pdf", Math.floor(Date.now() / 1000) - 1, sig, "secret"),
		).toBe(false);
	});
});

describe("externalizeAttachments", () => {
	function fakeBucket() {
		const store = new Map<string, Uint8Array>();
		return {
			store,
			BUCKET: {
				put: async (key: string, value: Uint8Array) => {
					store.set(key, value);
				},
			} as unknown as R2Bucket,
		};
	}

	it("leaves small attachments inline", async () => {
		const { BUCKET, store } = fakeBucket();
		const result = await externalizeAttachments(
			{ BUCKET },
			cfg,
			"msg-1",
			[{ filename: "a.txt", type: "text/plain", content: "aGk=" }],
			"https://mail.example.com",
		);
		expect(result.externalized).toBe(false);
		expect(result.attachments).toHaveLength(1);
		expect(store.size).toBe(0);
	});

	it("moves oversized attachments to R2 and returns signed links", async () => {
		const { BUCKET, store } = fakeBucket();
		const big = "A".repeat(1024);
		const result = await externalizeAttachments(
			{ BUCKET },
			{ ...cfg, maxAttachmentBytes: 100 },
			"msg-2",
			[{ filename: "big.bin", type: "application/octet-stream", content: big }],
			"https://mail.example.com",
		);
		expect(result.externalized).toBe(true);
		expect(result.attachments).toHaveLength(0);
		expect(result.links).toHaveLength(1);
		expect(result.links[0].url).toContain("https://mail.example.com/api/v1/public/outbound/");
		expect(result.links[0].url).toContain("sig=");
		expect(store.size).toBe(1);
	});
});

describe("cloudflare sendEmail binding", () => {
	it("treats a binding that returns nothing as a success (local Miniflare)", async () => {
		const binding = { send: async () => undefined } as unknown as Parameters<
			typeof sendEmail
		>[0];
		const result = await sendEmail(binding, {
			to: "you@example.org",
			from: "me@example.com",
			subject: "hi",
			text: "hello",
		});
		expect(result.messageId).toBe("");
	});

	it("passes threading headers and attachments through to the binding", async () => {
		let captured: Record<string, unknown> | undefined;
		const binding = {
			send: async (message: Record<string, unknown>) => {
				captured = message;
				return { messageId: "cf-1" };
			},
		} as unknown as Parameters<typeof sendEmail>[0];

		const result = await sendEmail(binding, {
			to: "you@example.org",
			from: { email: "me@example.com", name: "Me" },
			subject: "re: hi",
			html: "<p>hello</p>",
			headers: { "In-Reply-To": "<parent@example.org>" },
			attachments: [
				{ filename: "a.txt", type: "text/plain", content: "aGk=" },
			],
		});

		expect(result.messageId).toBe("cf-1");
		expect(captured?.headers).toEqual({ "In-Reply-To": "<parent@example.org>" });
		expect((captured?.attachments as unknown[]).length).toBe(1);
	});
});

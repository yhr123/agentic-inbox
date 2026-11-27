import { describe, expect, it } from "vitest";
import {
	classifyInbound,
	formatAuth,
	parseAuthenticationResults,
	scoreInbound,
} from "../../workers/lib/spam";
import { Folders } from "../../shared/folders";

const options = { threshold: 0.5, action: "folder" as const };

describe("parseAuthenticationResults", () => {
	it("reads spf/dkim/dmarc from a typical header", () => {
		const value =
			"mx.cloudflare.net; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass";
		expect(parseAuthenticationResults(value)).toEqual({
			spf: "pass",
			dkim: "pass",
			dmarc: "pass",
		});
	});

	it("lets the last occurrence of a mechanism win", () => {
		const value = "spf=fail; dkim=none; spf=pass";
		expect(parseAuthenticationResults(value).spf).toBe("pass");
	});

	it("returns an empty object when the header is missing", () => {
		expect(parseAuthenticationResults(null)).toEqual({});
	});
});

describe("scoreInbound", () => {
	it("flags a message that fails DMARC and SPF", () => {
		const { score, reasons } = scoreInbound({
			fromAddress: "promo@cheap-stuff.top",
			fromDomain: "cheap-stuff.top",
			subject: "You won",
			authenticationResults: "spf=fail; dkim=none; dmarc=fail",
			hasDateHeader: true,
		});
		expect(score).toBeGreaterThanOrEqual(0.7);
		expect(reasons).toContain("dmarc-fail");
		expect(reasons).toContain("spf-fail");
	});

	it("keeps authenticated mail at the bottom of the scale", () => {
		const { score } = scoreInbound({
			fromAddress: "friend@example.com",
			fromDomain: "example.com",
			subject: "Lunch?",
			authenticationResults: "spf=pass; dkim=pass; dmarc=pass",
			hasDateHeader: true,
		});
		expect(score).toBeLessThan(0.2);
	});

	it("adds a penalty when a sender spoofs one of our own domains", () => {
		const { reasons } = scoreInbound({
			fromAddress: "ceo@mydomain.com",
			fromDomain: "mydomain.com",
			recipientAddresses: ["me@mydomain.com"],
			subject: "urgent transfer",
			authenticationResults: "spf=fail; dkim=fail; dmarc=fail",
			hasDateHeader: true,
		});
		expect(reasons).toContain("spoofed-own-domain");
	});

	it("notes the absence of any authentication result", () => {
		const { reasons } = scoreInbound({ subject: "hello", hasDateHeader: true });
		expect(reasons).toContain("no-authentication-results");
	});
});

describe("classifyInbound", () => {
	const spammy = {
		fromAddress: "winner@cheap-stuff.top",
		fromDomain: "cheap-stuff.top",
		subject: "Claim your prize",
		authenticationResults: "spf=fail; dkim=fail; dmarc=fail",
		hasDateHeader: true,
	};

	it("files failing mail into Spam", () => {
		expect(classifyInbound(spammy, options).folder).toBe(Folders.SPAM);
	});

	it("keeps allowlisted senders in the inbox regardless of score", () => {
		const verdict = classifyInbound(spammy, {
			...options,
			allowlist: ["cheap-stuff.top"],
		});
		expect(verdict.folder).toBe(Folders.INBOX);
		expect(verdict.reasons).toContain("sender-allowlisted");
	});

	it("does nothing when SPAM_ACTION=inbox", () => {
		expect(
			classifyInbound(spammy, { threshold: 0.1, action: "inbox" }).folder,
		).toBe(Folders.INBOX);
	});

	it("respects a higher threshold", () => {
		// 0.45 (dmarc) + 0.25 (spf) = 0.70, which sits below a 0.8 threshold.
		const borderline = {
			fromAddress: "news@example.com",
			fromDomain: "example.com",
			subject: "Weekly digest",
			authenticationResults: "spf=fail; dkim=none; dmarc=fail",
			hasDateHeader: true,
		};
		expect(classifyInbound(borderline, { threshold: 0.8, action: "folder" }).folder).toBe(
			Folders.INBOX,
		);
		expect(classifyInbound(borderline, { threshold: 0.5, action: "folder" }).folder).toBe(
			Folders.SPAM,
		);
	});
});

describe("formatAuth", () => {
	it("renders a compact summary with none for missing mechanisms", () => {
		expect(formatAuth({ spf: "pass", dmarc: "fail" })).toBe(
			"spf=pass dkim=none dmarc=fail",
		);
	});
});

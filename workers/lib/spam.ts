// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Inbound spam triage.
 *
 * [LOCAL] Deliberately dependency-free and deterministic: every rule is a
 * weighted signal, the verdict is a threshold, and the reasons are returned
 * so the UI (and the tests) can explain *why* a message was filed as spam.
 *
 * Design notes:
 *  - We never reject at SMTP time. Email Routing would then generate backscatter
 *    and we would lose the chance to recover a false positive.
 *  - SPF/DKIM results come from the `Authentication-Results` header that the
 *    MX added. Cloudflare only *requires* them for forwarding, so a
 *    storage-only Worker can and does receive unauthenticated mail; that is
 *    exactly the traffic this module scores.
 */
import { Folders } from "../../shared/folders";

export interface AuthVerdict {
	spf?: string;
	dkim?: string;
	dmarc?: string;
}

export interface InboundSignals {
	fromAddress?: string | null;
	fromDomain?: string | null;
	recipientAddresses?: readonly string[];
	subject?: string | null;
	hasHtml?: boolean;
	hasText?: boolean;
	htmlLength?: number;
	linkCount?: number;
	hasDateHeader?: boolean;
	replyToAddress?: string | null;
	authenticationResults?: string | null;
	receivedSpf?: string | null;
}

export interface SpamVerdict {
	score: number;
	folder: typeof Folders.INBOX | typeof Folders.SPAM;
	reasons: string[];
	auth: AuthVerdict;
}

const MECHANISM_RE = /(spf|dkim|dmarc)\s*=\s*([a-zA-Z]+)/g;

/**
 * Extract spf/dkim/dmarc results. The last occurrence of each mechanism wins:
 * headers are prepended by each hop, so the value added closest to us is the
 * most recent one.
 */
export function parseAuthenticationResults(value?: string | null): AuthVerdict {
	const out: AuthVerdict = {};
	if (!value) return out;
	for (const match of value.matchAll(MECHANISM_RE)) {
		const mechanism = match[1].toLowerCase() as keyof AuthVerdict;
		out[mechanism] = match[2].toLowerCase();
	}
	return out;
}

const SPAM_SUBJECT_PATTERNS: Array<{ re: RegExp; weight: number; reason: string }> = [
	{
		re: /\b(viagra|casino|lottery|payday\s?loan|bitcoin\s?giveaway|crypto\s?doubler)\b/i,
		weight: 0.2,
		reason: "subject-matches-spam-phrase",
	},
	{
		re: /(發票|代開|賭場|彩票|貸款|刷單|兼職日結|免費領取|點擊領取)/,
		weight: 0.2,
		reason: "subject-matches-spam-phrase-zh",
	},
	{
		re: /(?:^|\s)(?:re|fwd?)\s*:\s*(?:re|fwd?)\s*:/i,
		weight: 0.05,
		reason: "subject-repeated-reply-prefix",
	},
];

const SUSPICIOUS_TLDS = new Set([
	"zip",
	"mov",
	"top",
	"xyz",
	"click",
	"country",
	"gq",
	"tk",
	"ml",
	"cf",
	"work",
	"loan",
]);

function registrableDomain(domain?: string | null): string | null {
	if (!domain) return null;
	const parts = domain.toLowerCase().split(".").filter(Boolean);
	if (parts.length < 2) return domain.toLowerCase();
	return parts.slice(-2).join(".");
}

export function domainOf(address?: string | null): string | null {
	if (!address) return null;
	const at = address.lastIndexOf("@");
	if (at < 0) return null;
	return address.slice(at + 1).toLowerCase();
}

/**
 * Score an inbound message. `threshold` is applied by the caller so the same
 * signals can be reused for logging.
 */
export function scoreInbound(signals: InboundSignals): {
	score: number;
	reasons: string[];
	auth: AuthVerdict;
} {
	const auth = parseAuthenticationResults(signals.authenticationResults);
	const reasons: string[] = [];
	let score = 0;

	const spf = auth.spf ?? signals.receivedSpf?.toLowerCase();
	const dkim = auth.dkim;
	const dmarc = auth.dmarc;

	if (dmarc === "fail") {
		score += 0.45;
		reasons.push("dmarc-fail");
	} else if (dmarc === "pass") {
		score -= 0.1;
		reasons.push("dmarc-pass");
	}

	if (spf === "fail") {
		score += 0.25;
		reasons.push("spf-fail");
	} else if (spf === "softfail") {
		score += 0.1;
		reasons.push("spf-softfail");
	}

	if (dkim === "fail") {
		score += 0.2;
		reasons.push("dkim-fail");
	}

	if (!spf && !dkim && !dmarc) {
		score += 0.15;
		reasons.push("no-authentication-results");
	}

	// A domain that fails authentication while claiming to be one of our own
	// recipients is the classic spoofing pattern.
	const fromDomain = registrableDomain(signals.fromDomain ?? domainOf(signals.fromAddress));
	const recipientDomains = new Set(
		(signals.recipientAddresses ?? [])
			.map((address) => registrableDomain(domainOf(address)))
			.filter((value): value is string => Boolean(value)),
	);
	if (fromDomain && recipientDomains.has(fromDomain) && (dmarc === "fail" || dkim === "fail")) {
		score += 0.2;
		reasons.push("spoofed-own-domain");
	}

	const subject = signals.subject ?? "";
	for (const pattern of SPAM_SUBJECT_PATTERNS) {
		if (pattern.re.test(subject)) {
			score += pattern.weight;
			reasons.push(pattern.reason);
			break;
		}
	}

	if (fromDomain) {
		const tld = fromDomain.split(".").pop() ?? "";
		if (SUSPICIOUS_TLDS.has(tld)) {
			score += 0.1;
			reasons.push(`suspicious-tld:${tld}`);
		}
	}

	if (signals.hasHtml && !signals.hasText && (signals.linkCount ?? 0) >= 10) {
		score += 0.15;
		reasons.push("html-only-link-heavy");
	}

	if (signals.hasDateHeader === false) {
		score += 0.1;
		reasons.push("missing-date-header");
	}

	// Reply-To on a different registrable domain than From is weak evidence on
	// its own; mailing lists do it legitimately, so the weight stays small.
	const replyToDomain = registrableDomain(domainOf(signals.replyToAddress));
	if (fromDomain && replyToDomain && replyToDomain !== fromDomain) {
		score += 0.05;
		reasons.push("reply-to-domain-mismatch");
	}

	const clamped = Math.min(Math.max(score, 0), 1);
	return { score: Math.round(clamped * 100) / 100, reasons, auth };
}

export interface ClassifyOptions {
	threshold: number;
	action: "folder" | "inbox";
	allowlist?: readonly string[];
}

export function classifyInbound(
	signals: InboundSignals,
	options: ClassifyOptions,
): SpamVerdict {
	const from = (signals.fromAddress ?? "").toLowerCase();
	const allowed = (options.allowlist ?? []).map((entry) => entry.toLowerCase());
	const isAllowed =
		from.length > 0 &&
		allowed.some((entry) => from === entry || from.endsWith(`@${entry}`));

	const { score, reasons, auth } = scoreInbound(signals);

	if (isAllowed) {
		return {
			score,
			folder: Folders.INBOX,
			reasons: [...reasons, "sender-allowlisted"],
			auth,
		};
	}

	const isSpam = options.action === "folder" && score >= options.threshold;
	return {
		score,
		folder: isSpam ? Folders.SPAM : Folders.INBOX,
		reasons,
		auth,
	};
}

/** Compact `spf=pass dkim=fail dmarc=fail` summary for storage/UI. */
export function formatAuth(auth: AuthVerdict): string {
	return (["spf", "dkim", "dmarc"] as const)
		.map((key) => `${key}=${auth[key] ?? "none"}`)
		.join(" ");
}

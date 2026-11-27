// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Amazon SES v2 `SendEmail` with a raw MIME payload.
 *
 * [LOCAL] Verified against the SES v2 API reference:
 *   POST /v2/email/outbound-emails
 *   { FromEmailAddress, Destination: { ToAddresses, CcAddresses, BccAddresses },
 *     Content: { Raw: { Data: <base64 MIME> } }, ConfigurationSetName? }
 * SigV4 is produced by aws4fetch, which signs with Web Crypto and therefore
 * runs unchanged inside Workers.
 *
 * `SES_ENDPOINT` lets the same code talk to a local emulator. Raw payloads are
 * capped at 40 MB by SES (base64 included), so the check happens before we
 * spend bandwidth on a request that would be rejected.
 */
import { AwsClient } from "aws4fetch";
import type { MailboxConfig } from "./config";
import { mimeToBase64 } from "./mime";

export interface SesSendParams {
	raw: string;
	from: string;
	to: readonly string[];
	cc?: readonly string[];
	bcc?: readonly string[];
}

export interface SesSendResult {
	messageId: string;
	provider: "ses";
}

const SES_RAW_LIMIT_BYTES = 40 * 1024 * 1024;

export function sesEndpoint(cfg: MailboxConfig): string {
	return (
		cfg.sesEndpoint?.replace(/\/+$/, "") ??
		`https://email.${cfg.sesRegion}.amazonaws.com`
	);
}

export function buildSesRequestBody(params: SesSendParams, configurationSet?: string) {
	const body: Record<string, unknown> = {
		FromEmailAddress: params.from,
		Destination: {
			ToAddresses: [...params.to],
			...(params.cc?.length ? { CcAddresses: [...params.cc] } : {}),
			...(params.bcc?.length ? { BccAddresses: [...params.bcc] } : {}),
		},
		Content: { Raw: { Data: mimeToBase64(params.raw) } },
	};
	if (configurationSet) body.ConfigurationSetName = configurationSet;
	return body;
}

export async function sendRawViaSes(
	cfg: MailboxConfig,
	params: SesSendParams,
	fetcher: typeof fetch = fetch,
): Promise<SesSendResult> {
	if (!cfg.sesAccessKeyId || !cfg.sesSecretAccessKey) {
		throw new Error("SES credentials are not configured (SES_ACCESS_KEY_ID / SES_SECRET_ACCESS_KEY)");
	}

	const body = buildSesRequestBody(params, cfg.sesConfigurationSet);
	const serialised = JSON.stringify(body);
	if (serialised.length > SES_RAW_LIMIT_BYTES) {
		throw new Error(
			`SES raw message exceeds the 40 MB API limit (${serialised.length} bytes after base64)`,
		);
	}

	const client = new AwsClient({
		accessKeyId: cfg.sesAccessKeyId,
		secretAccessKey: cfg.sesSecretAccessKey,
		sessionToken: cfg.sesSessionToken,
		service: "ses",
		region: cfg.sesRegion,
	});

	// sign() (rather than client.fetch) keeps the transport injectable, which is
	// what lets the tests assert on the exact SigV4 request without a network.
	const signed = await client.sign(`${sesEndpoint(cfg)}/v2/email/outbound-emails`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: serialised,
	});
	const response = await fetcher(signed);

	const text = await response.text();
	if (!response.ok) {
		throw new Error(`SES rejected the message (${response.status}): ${text.slice(0, 500)}`);
	}

	let messageId = "";
	try {
		messageId = (JSON.parse(text) as { MessageId?: string }).MessageId ?? "";
	} catch {
		// A 200 with an empty body still means "accepted"; keep going.
	}

	return { messageId, provider: "ses" };
}

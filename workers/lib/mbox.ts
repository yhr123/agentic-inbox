// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * mboxrd serialisation.
 *
 * [LOCAL] mboxrd (rather than plain mboxo) is the only variant that survives a
 * round trip: any body line that already looks like a `From ` separator gets
 * one extra `>`, and readers strip exactly one on import. Without this,
 * importing an exported mailbox silently corrupts messages that quote
 * other messages.
 */

const CRLF = "\r\n";

/** Day-of-week/Mon naming used in the mbox `From ` line (ctime style). */
function ctime(date: Date): string {
	return date.toUTCString().slice(0, 24); // "Fri, 27 Nov 2026 09:00:00"
}

export function mboxFromLine(sender: string, date: Date): string {
	const address = sender.includes("@") ? sender : "MAILER-DAEMON";
	return `From ${address} ${ctime(date)}`;
}

/** Escape `From ` at the start of a line (including already-escaped ones). */
export function mboxrdEscape(body: string): string {
	return body.replace(/(^|\n)(>*From )/g, (_match, lead: string, rest: string) => {
		return `${lead}>${rest}`;
	});
}

export interface MboxInput {
	raw: string;
	sender: string;
	date: Date;
}

/**
 * Produce one mboxrd entry. `raw` is the RFC822 source with CRLF or LF line
 * endings; the output always uses LF because every mbox consumer accepts it
 * and it keeps the stream smaller.
 */
export function toMboxEntry({ raw, sender, date }: MboxInput): string {
	const normalised = raw.replace(/\r\n/g, "\n");
	const escaped = mboxrdEscape(normalised);
	const suffix = escaped.endsWith("\n") ? "" : "\n";
	return `${mboxFromLine(sender, date)}\n${escaped}${suffix}\n`;
}

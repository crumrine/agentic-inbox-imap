// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Shared email helpers to eliminate duplication across API routes, MCP, and agent.
 *
 * Includes: DO stub helpers, sender validation, message-ID generation,
 * threading, HTML utilities, and tool-logic (getFullEmail / getFullThread).
 */
import { suspiciousText, type MailScope } from "../../shared/mail-scope";
import type { MailboxDO } from "../durableObject";
import type { EmailFull } from "./schemas";
import {
	type AliasEnv,
	hasMailbox,
	normalizeAddress,
	readDeliveryAlias,
	resolveAlias,
} from "./aliases";
import { Folders } from "../../shared/folders";
import type { Env } from "../types";
import { formatQuotedDate } from "../../shared/dates";

// ── DO Stub ────────────────────────────────────────────────────────

/**
 * Resolve a MailboxDO stub from a mailbox email address.
 * Replaces the repeated 3-line ns.idFromName / ns.get pattern.
 */
export function getMailboxStub(
	env: Env,
	mailboxId: string,
): DurableObjectStub<MailboxDO> {
	const ns = env.MAILBOX;
	const id = ns.idFromName(mailboxId);
	return ns.get(id);
}

// ── Mailbox Listing ────────────────────────────────────────────────

/**
 * List all mailboxes from R2 bucket metadata.
 */
export async function listMailboxes(
	bucket: R2Bucket,
): Promise<{ id: string; email: string }[]> {
	const list = await bucket.list({ prefix: "mailboxes/" });
	return list.objects.map((obj) => {
		const id = obj.key.replace("mailboxes/", "").replace(".json", "");
		return { id, email: id };
	});
}

// ── Sender Validation ──────────────────────────────────────────────

/**
 * Normalise to/from addresses and validate the sender matches the mailbox.
 * Returns the normalised values or throws with a user-facing message.
 *
 * `allowedSenders` widens the invariant from "From must equal the mailbox" to
 * "the mailbox, or one of these addresses". It is a caller-supplied list of
 * addresses **already verified** to alias to this mailbox — never a pattern,
 * never a domain. Nothing in here infers membership; a caller that does not
 * pass the list gets the original, strictest behaviour, so every existing call
 * site (including the SMTP submission path in workers/routes/imap-api.ts) keeps
 * exactly the strictness it had.
 *
 * The verification itself is async, so it cannot happen inside this function
 * without changing its signature for every caller. `validateSenderWithAliases`
 * below is the async front door that does the registry read and then delegates
 * here; this stays synchronous and stays the single definition of "the sender
 * matches".
 */
export function validateSender(
	to: string | string[],
	from: string | { email: string; name: string },
	mailboxId: string,
	allowedSenders: readonly string[] = [],
): { toStr: string; fromEmail: string; fromDomain: string } {
	const toStr = (Array.isArray(to) ? to.join(", ") : to).toLowerCase();
	const fromEmail = (typeof from === "string" ? from : from.email).toLowerCase();

	const permitted =
		fromEmail === mailboxId.toLowerCase() ||
		allowedSenders.some((a) => a.trim().toLowerCase() === fromEmail);
	if (!permitted) {
		throw new SenderValidationError("From address must match the mailbox email address");
	}

	const fromDomain = fromEmail.split("@")[1];
	if (!fromDomain) {
		throw new SenderValidationError("Invalid sender email address");
	}

	return { toStr, fromEmail, fromDomain };
}

/**
 * `validateSender`, plus one registry read that lets the mailbox send as an
 * address verified to alias to it.
 *
 * The verification is a keyed read of `aliases/{from}.json` and a comparison of
 * what it points at against this mailbox. It is deliberately *not* a check that
 * the address is on a configured domain: that would let anyone past the Access
 * gate send as any address the deployment owns, which is precisely the spoof
 * the equality check was there to stop. Send is not a hot path, so the read is
 * affordable — and it is skipped entirely when From already equals the mailbox.
 *
 * ## `proven`, and why a wildcard needs it
 *
 * `resolveAlias` is exact-only, so a **domain-wildcard** alias (`brian@`) is
 * invisible here, on purpose: resolving one from a From address alone would
 * mean "this mailbox may send as brian@ on any domain in the world", which is
 * the spoof this function exists to refuse. A wildcard's permission comes from
 * somewhere else entirely — a message having *arrived* at that address — and
 * only one function establishes it, `resolveSendAs`. `proven` is where its
 * answer comes back in.
 *
 * So `proven` is not "addresses the caller would like allowed". It is the
 * output of `resolveSendAs`, which can only ever return the mailbox's own
 * address or one re-resolved from a stored `delivered_to`. Anything else
 * passed here would let the caller grant itself a spoof.
 */
export async function validateSenderWithAliases(
	env: AliasEnv,
	to: string | string[],
	from: string | { email: string; name: string },
	mailboxId: string,
	proven: readonly string[] = [],
): Promise<{ toStr: string; fromEmail: string; fromDomain: string }> {
	const fromEmail = normalizeAddress(typeof from === "string" ? from : from.email);
	const mailbox = normalizeAddress(mailboxId);

	const allowedSenders: string[] = proven.map(normalizeAddress);
	if (fromEmail !== mailbox && !allowedSenders.includes(fromEmail)) {
		const owner = await resolveAlias(env, fromEmail);
		if (owner === mailbox) allowedSenders.push(fromEmail);
	}

	return validateSender(to, from, mailboxId, allowedSenders);
}

/**
 * Which address a reply or forward should go out as, when the caller named
 * none: the address the message being answered was delivered to, or the
 * mailbox's own address.
 *
 * ## The stored value is a hint, never an authorisation
 *
 * `delivered_to` was written when the message arrived, possibly months ago.
 * Between then and now the alias can have been deleted, or re-pointed at a
 * different mailbox — `createAlias(..., { allowRepoint: true })` exists and
 * the settings page uses it. So the stored address is re-resolved against the
 * registry here, on every send, and is used only if it still points at *this*
 * mailbox. Anything else falls back to the mailbox's own address rather than
 * failing the send: the user asked to reply, and refusing because a piece of
 * configuration changed underneath them would be a worse answer than replying
 * as themselves.
 *
 * Falling back is safe precisely because the fallback is the one address the
 * mailbox can always send as. This function can therefore only ever return an
 * address the caller is entitled to, which is why `validateSenderWithAliases`
 * running over its result afterwards is a belt-and-braces check rather than
 * the load-bearing one.
 *
 * NULL/undefined `deliveredTo` — every row written before migration 11, and
 * every outbound row — means "not known", and lands on the same fallback.
 */
export async function resolveReplyFrom(
	env: AliasEnv,
	mailboxId: string,
	deliveredTo: string | null | undefined,
): Promise<string> {
	return (await resolveSendAs(env, mailboxId, deliveredTo)).address;
}

/**
 * The address a send should go out as, together with the display name that
 * address is configured to present itself under.
 *
 * The two travel together because they come out of the same record and the
 * same one R2 read; splitting them into two lookups would double the reads and
 * — worse — open a window where the address comes from one version of the
 * record and the name from another.
 */
export interface SendAsIdentity {
	/** Always an address this mailbox is entitled to send as. */
	address: string;
	/**
	 * The alias's configured display name, in the three states documented on
	 * `AliasDisplayName` in workers/lib/aliases.ts: `undefined` is "not
	 * configured, leave the display name alone", `""` is "configured blank,
	 * send a bare address", anything else is the name to use.
	 *
	 * Always `undefined` when `address` is the mailbox's own address, which has
	 * no alias record and therefore nothing configured on it.
	 */
	name?: string;
}

/**
 * `resolveReplyFrom`, plus the display name off the same record.
 *
 * Everything in the block comment above about the stored `delivered_to` being
 * a hint rather than an authorisation applies here unchanged — this is the
 * function that actually performs that re-resolution, and `resolveReplyFrom`
 * is now a projection of it. The name is only ever taken from a record that
 * has just been confirmed to point at *this* mailbox, so a re-pointed alias
 * cannot lend its name to a mailbox that no longer owns it.
 *
 * ## This is the only place a domain wildcard can authorise a send
 *
 * `deliveredTo` is not an address the caller chose. It is the column
 * `resolveInboundDelivery` wrote when the message arrived, from the SMTP
 * envelope, and a message physically arriving at `brian@b.example` is what
 * proves Cloudflare routes `b.example` here — which proves the account owns
 * it. That is the delivery evidence a `brian@` wildcard needs, and it is why
 * this is one of the two places allowed to pass `allowWildcard` to
 * `readDeliveryAlias`, and why `resolveAlias` may not be consulted at all.
 * `resolveInboundDelivery` is the other, on the envelope recipient itself;
 * everything here is that same address read back out of the column it wrote.
 *
 * `sentFrom` is a selected address or a Sent row's sender, never evidence. It can select an
 * exact alias without inbound history; a wildcard is allowed only when the
 * caller also supplies the same address read from an inbound `delivered_to`.
 * `resolveSelectedSender` obtains that evidence from this mailbox's stored mail.
 * An inbound row without `delivered_to` still falls back to the mailbox.
 *
 * The extra `hasMailbox` check applies the same precedence outbound that
 * `resolveInboundDelivery` applies inbound: a wildcard never speaks for an
 * address that has since become somebody's real mailbox. It costs one keyed
 * read, only on the wildcard branch of a send — which is not a hot path — and
 * it closes the window where a mailbox created after the message arrived
 * would otherwise still be spoofable by the wildcard's owner.
 */
export async function resolveSendAs(
	env: AliasEnv,
	mailboxId: string,
	deliveredTo: string | null | undefined,
	sentFrom?: string,
): Promise<SendAsIdentity> {
	const mailbox = normalizeAddress(mailboxId);
	const candidate = normalizeAddress(sentFrom ?? deliveredTo ?? "");
	if (!candidate || candidate === mailbox) return { address: mailbox };

	const match = await readDeliveryAlias(env, candidate, {
		allowWildcard: sentFrom === undefined || candidate === normalizeAddress(deliveredTo ?? ""),
	});
	if (!match || match.record.mailbox !== mailbox) return { address: mailbox };
	if (match.via === "wildcard" && (await hasMailbox(env, candidate))) {
		return { address: mailbox };
	}

	const { name } = match.record;
	return { address: candidate, ...(name !== undefined ? { name } : {}) };
}

/** Preserve an outbound identity; wildcard permission still needs inbound evidence. */
export async function resolveMessageSendAs(
	env: AliasEnv,
	stub: DurableObjectStub<MailboxDO>,
	mailboxId: string,
	original: Pick<EmailFull, "sender" | "folder_id" | "delivered_to">,
): Promise<SendAsIdentity> {
	if (original.folder_id !== Folders.SENT) {
		return resolveSendAs(env, mailboxId, original.delivered_to);
	}
	return await resolveSelectedSender(env, stub, mailboxId, original.sender)
		?? { address: normalizeAddress(mailboxId) };
}

/** An explicit choice must succeed as requested or fail, never silently fall back. */
export async function resolveSelectedSender(
	env: AliasEnv,
	stub: DurableObjectStub<MailboxDO>,
	mailboxId: string,
	requested: string,
): Promise<SendAsIdentity | null> {
	const sender = normalizeAddress(requested);
	if (!sender) return null;
	if (sender === normalizeAddress(mailboxId)) return { address: sender };
	const deliveredTo = await stub.hasReceivedAddress(sender) ? sender : null;
	const identity = await resolveSendAs(env, mailboxId, deliveredTo, sender);
	return identity.address === sender ? identity : null;
}

/**
 * The `from` value to hand the send path, given what the caller asked for and
 * what the routing address turned out to be.
 *
 * `from_name` exists so a client can omit `from` — the only way to opt into
 * automatic send-as — and still put a display name on the envelope. It is
 * ignored when `from` is given, because that form already carries its own.
 *
 * ## A configured alias name outranks `from_name`
 *
 * `from_name` is the mailbox's own display name: the SPA fills it from the
 * mailbox settings, so it is a personal name. A display name configured *on
 * the alias* is a statement about how that one address presents itself, and
 * the reason to configure one is precisely to keep the personal name off a
 * role address. So when the alias has one it wins, and a name configured as
 * blank strips `from_name` too rather than letting it back in through the side
 * door. An alias with nothing configured changes nothing at all: `from_name`
 * applies exactly as it did before.
 */
export function applySendAs(
	requested: string | { email: string; name: string } | undefined,
	sendAs: SendAsIdentity,
	fromName: string | undefined,
): string | { email: string; name: string } {
	if (requested !== undefined) return requested;
	if (sendAs.name !== undefined) {
		// A bare string `from` is what every downstream builder renders as an
		// address with no display name.
		return sendAs.name === "" ? sendAs.address : { email: sendAs.address, name: sendAs.name };
	}
	return fromName ? { email: sendAs.address, name: fromName } : sendAs.address;
}

export class SenderValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SenderValidationError";
	}
}

// ── Message ID ─────────────────────────────────────────────────────

/**
 * Generate an internal UUID and a proper RFC 2822 Message-ID.
 */
export function generateMessageId(fromDomain: string): {
	messageId: string;
	outgoingMessageId: string;
} {
	const messageId = crypto.randomUUID();
	const outgoingMessageId = `${messageId}@${fromDomain}`;
	return { messageId, outgoingMessageId };
}

// ── Threading ──────────────────────────────────────────────────────

/**
 * Build the References chain and In-Reply-To from an original email.
 */
export function buildReferencesChain(original: EmailFull): {
	originalMsgId: string;
	references: string[];
	threadId: string;
} {
	const originalMsgId = original.message_id || original.id;
	let existingRefs: string[] = [];
	if (original.email_references) {
		try {
			existingRefs = JSON.parse(original.email_references);
		} catch {
			// Malformed JSON in email_references — treat as empty
		}
	}
	const references = [...existingRefs, originalMsgId].filter(Boolean);
	const threadId = original.thread_id || original.id;
	return { originalMsgId, references, threadId };
}

/**
 * Build threading headers (In-Reply-To + References) for the email binding.
 */
export function buildThreadingHeaders(
	originalMsgId: string,
	references: string[],
): Record<string, string> {
	return {
		"In-Reply-To": `<${originalMsgId}>`,
		...(references.length > 0
			? { References: references.map((r) => `<${r}>`).join(" ") }
			: {}),
	};
}

// ── Draft-follows-in_reply_to ──────────────────────────────────────

/**
 * If the given email is a draft with an in_reply_to, resolve the real original.
 * Used by reply/forward routes to avoid threading against the draft itself.
 */
export async function resolveOriginalEmail(
	stub: DurableObjectStub<MailboxDO>,
	email: EmailFull,
): Promise<EmailFull> {
	if (email.folder_id === Folders.DRAFT && email.in_reply_to) {
		const realOriginal = (await stub.getEmail(email.in_reply_to)) as EmailFull | null;
		if (realOriginal) return realOriginal;
	}
	return email;
}

// ── HTML Utilities ─────────────────────────────────────────────────

/**
 * Escape all five OWASP-recommended HTML special characters in plain text.
 * Safe for use in both text content and attribute contexts.
 */
export function escapeHtml(text: string): string {
	if (!text) return "";
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Convert plain text to a simple HTML block with preserved whitespace.
 * Uses both `white-space:pre-wrap` (modern clients) and `<br>` tags
 * (clients that strip inline styles, e.g. Outlook) as a belt-and-suspenders approach.
 */
export function textToHtml(text: string): string {
	if (!text) return "";
	const escaped = escapeHtml(text).replace(/\n/g, "<br>");
	return `<div style="white-space:pre-wrap">${escaped}</div>`;
}

/**
 * Strip HTML tags and normalize whitespace to produce plain text.
 * Removes <style> and <script> blocks first to avoid injecting their
 * content into the output.
 */
export function stripHtmlToText(html: string): string {
	if (!html) return "";
	return html
		.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
		.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Format a date string for use in quoted reply blocks.
 * @deprecated Use `formatQuotedDate` from `shared/dates` directly.
 */
export const formatEmailDate = formatQuotedDate;

/**
 * Build a quoted reply block HTML string from original email data.
 */
export function buildQuotedReplyBlock(original: {
	date?: string;
	sender?: string;
	body?: string;
}): string {
	if (!original.body) return "";
	
	// HTML-escape sender and date to prevent injection
	const originalSender = escapeHtml(original.sender || "unknown");
	const originalDate = escapeHtml(formatEmailDate(original.date || ""));

	// Sanitize the body to plain text to prevent stored XSS.
	// The original HTML renders safely in the sandboxed iframe, but quoted
	// reply blocks are injected into the compose editor and outgoing emails
	// where raw HTML would execute. Convert to escaped plain text instead.
	const plainBody = stripHtmlToText(original.body);
	const bodyToQuote = escapeHtml(plainBody).replace(/\n/g, "<br>");

	return `<br><blockquote style="border-left: 2px solid #ccc; margin: 0; padding-left: 1em; color: #666;">On ${originalDate}, ${originalSender} wrote:<br><br>${bodyToQuote}</blockquote>`;
}

// ── Client Email Projection ─────────────────────────────────────────

/**
 * The `emails` columns that are safe to hand to something outside the DO's
 * own trust boundary — the SPA, the MCP tool results, and the AI agent's
 * context. An allowlist, so a column added to the table later cannot
 * silently start crossing this boundary.
 *
 * Migration 9 added `uid`, `answered`, `deleted`, `flags`, `rfc822_size` and
 * `raw_key` for IMAP, and the wide-row reads (`getEmail`, `getThreadEmails`)
 * hand back whole rows, so all six started leaking out through both the SPA
 * endpoints (DEV-679) and `getFullEmail`/`getFullThread` below (DEV-688),
 * which feed the MCP `get_email`/`get_thread` tool results and, from there,
 * an LLM's context window. None of the six mean anything to a client or a
 * model, and `raw_key` names an object in R2 — an internal storage path
 * that has no business appearing in prompt content.
 *
 * `/mcp` is reachable by any external client past the Cloudflare Access
 * gate, not just the first-party SPA, so this boundary matters even though
 * neither leak is exploitable on its own (Access gates both).
 *
 * The narrowing lives here rather than in the DO on purpose: the IMAP read
 * paths, the raw-MIME code, `send_reply`/`send_email` and the reply/forward
 * routes all read the same wide rows directly (via `stub.getEmail`) and
 * legitimately need the full set — they are not projected through this.
 *
 * `delivered_to` (migration 11, DEV-692 part two) is here on purpose, unlike
 * those six. It is not an internal identifier: it is which of the mailbox's
 * own addresses the message arrived at, the same fact the `Delivered-To:`
 * header states, and `raw_headers` — already on this list — often carries
 * that header verbatim. It is also a closed set the operator controls, since
 * it can only ever be the mailbox id or an address in the alias registry, so
 * it is not attacker-supplied free text the way `sender` or `subject` are.
 * For a model it is the difference between drafting as `info@` and drafting
 * as the mailbox's own address, which is the whole point of the feature.
 *
 * Keep in step with the `Email` interface in app/types/index.ts. The thread
 * aggregate fields there (`thread_count`, `participants`, …) come from the
 * list queries, which already project explicitly, and are simply absent here.
 */
export const CLIENT_EMAIL_FIELDS = [
	"id", "thread_id", "folder_id", "subject", "sender", "recipient",
	"cc", "bcc", "date", "read", "starred", "body", "in_reply_to",
	"email_references", "message_id", "raw_headers", "snippet", "attachments",
	"delivered_to",
] as const;

/** Project a wide `emails` row down to `CLIENT_EMAIL_FIELDS`. */
export function toClientEmail(email: object): Record<string, unknown> {
	const row = email as Record<string, unknown>;
	const projected: Record<string, unknown> = {};
	for (const key of CLIENT_EMAIL_FIELDS) {
		if (key in row) projected[key] = row[key];
	}
    if (row.folder_id === Folders.SPAM) {
        // thread_id is an opaque lookup key, not display text. Truncating it
        // loses messages or selects an unrelated thread sharing that prefix.
        for (const key of ['subject', 'sender', 'recipient', 'cc', 'bcc', 'in_reply_to', 'email_references', 'message_id']) {
            if (key in projected) projected[key] = suspiciousText(projected[key], key === 'subject' ? 2048 : 512);
        }
        projected.body = suspiciousText(row.body);
        projected.raw_headers = null;
        projected.attachments = [];
    }
	return projected;
}

// ── Tool Logic (getFullEmail / getFullThread) ──────────────────────

type MailboxThreadReaderStub = {
	getThreadEmails: (threadId: string, scope?: MailScope) => Promise<EmailFull[]>;
};

/**
 * Fetch a single email and return it, narrowed to `CLIENT_EMAIL_FIELDS`,
 * with both HTML and plain-text body added. Returns null if not found.
 *
 * Feeds the MCP `get_email` tool result and the AI agent's context — see
 * the block comment on `CLIENT_EMAIL_FIELDS` for why this is narrowed.
 */
export async function getFullEmail(
	stub: DurableObjectStub<MailboxDO>,
	emailId: string,
    scope: MailScope = "normal",
) {
	const email = (await stub.getEmail(emailId, scope)) as EmailFull | null;
	if (!email) return null;

	const textBody = scope === "spam" ? suspiciousText(email.body) : email.body ? stripHtmlToText(email.body) : "";
	return { ...toClientEmail(scope === "spam" ? {...email, body:textBody, raw_headers:undefined, attachments:[]} : email), body_text: textBody, body_html: scope === "spam" ? undefined : email.body };
}

/**
 * Fetch all emails in a thread with full bodies in a single DO call, each
 * narrowed to `CLIENT_EMAIL_FIELDS`. Uses `getThreadEmails` which runs 2 SQL
 * queries (emails + attachments) instead of the previous N+1 pattern (1 list
 * query + N getEmail calls).
 *
 * Feeds the MCP `get_thread` tool result and the AI agent's context — see
 * the block comment on `CLIENT_EMAIL_FIELDS` for why this is narrowed.
 */
export async function getFullThread(
	stub: DurableObjectStub<MailboxDO>,
	threadId: string,
    scope: MailScope = "normal",
) {
	const threadStub = stub as unknown as MailboxThreadReaderStub;
	const emails = await threadStub.getThreadEmails(threadId, scope);

	const enriched: Record<string, unknown>[] = emails.map((email) => {
		const textBody = scope === "spam" ? suspiciousText(email.body) : email.body ? stripHtmlToText(email.body) : "";
		return { ...toClientEmail(scope === "spam" ? {...email, body:textBody, raw_headers:undefined, attachments:[]} : email), body_text: textBody };
	});

	// Already sorted ASC by the DO query, but ensure consistency
	enriched.sort(
		(a, b) => new Date(a.date as string).getTime() - new Date(b.date as string).getTime(),
	);

	return { thread_id: threadId, message_count: enriched.length, messages: enriched };
}

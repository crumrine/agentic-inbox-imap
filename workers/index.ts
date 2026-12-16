// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import PostalMime from "postal-mime";
import { mailScope } from "../shared/mail-scope";
import { toolMarkSpam, toolSetSenderPreference } from "./lib/tools";
import { authorizeManualFeedback, feedbackSchema, preferenceSchema } from "./lib/mail-scoring/feedback";
import { assessArrival, inspectableRaw, shouldQuarantine } from "./lib/mail-scoring/intake";
import { z } from "zod";
import { sendEmail } from "./email-sender";
import { storeAttachments, type StoredAttachment } from "./lib/attachments";
import {
	applySendAs,
	resolveSelectedSender,
	validateSenderWithAliases,
	SenderValidationError,
	generateMessageId,
	buildThreadingHeaders,
	listMailboxes,
	toClientEmail,
} from "./lib/email-helpers";
import {
	ALIAS_LOCAL_PART_MAX_CHARS,
	ALIAS_NAME_MAX_CHARS,
	createAlias,
	deleteAlias,
	type DeliveryCandidate,
	isAlias,
	isPlausibleWildcard,
	listAliases,
	normalizeAddress,
	resolveInboundDelivery,
	setAliasName,
} from "./lib/aliases";
import {
	createAppPassword,
	listAppPasswords,
	revokeAppPassword,
} from "./lib/credentials";
import { SendEmailRequestSchema } from "./lib/schemas";
import { handleReplyEmail, handleForwardEmail } from "./routes/reply-forward";
import { purgeR2Keys } from "./routes/imap-api";
import { buildAndStoreOutboundMime, storeRawMime } from "./lib/raw-mime";
import { Folders } from "../shared/folders";
import type { Env } from "./types";
import { requireMailbox, type MailboxContext } from "./lib/mailbox";

type AppContext = Context<MailboxContext>;

// -- Request body schemas (kept for validation) ---------------------

const CreateMailboxBody = z.object({
	email: z.string().email(),
	name: z.string().min(1),
	settings: z.record(z.any()).optional(), // unvalidated — agentSystemPrompt goes straight to AI
});

const AppPasswordBody = z.object({
	label: z.string().trim().min(1).max(128),
});

/**
 * An alias address: a real one, or a domain wildcard.
 *
 * A union rather than a loosened email check, so the exact-address branch keeps
 * the full `z.string().email()` it always had. The wildcard branch is a bare
 * local part with a trailing `@` and nothing after it — `brian@` — which is a
 * string `.email()` refuses and `isPlausibleAddress` refuses, which is exactly
 * what makes the two branches disjoint and the R2 key unambiguous.
 *
 * Note what is still a 400: `not-an-address`, with no `@` at all. The trailing
 * `@` has to be typed. A bare token is far more often a typo than a request to
 * catch every domain at once, and a typo that quietly became a catch-all would
 * be the worst failure this feature could have.
 */
const AliasAddress = z.union([
	z.string().trim().email().max(254),
	z
		.string()
		.trim()
		// One `@`, so a local part plus its sign.
		.max(ALIAS_LOCAL_PART_MAX_CHARS + 1)
		.refine((value) => isPlausibleWildcard(normalizeAddress(value))),
]);

const AliasBody = z.object({
	address: AliasAddress,
	/**
	 * Re-point an alias that already exists. Absent or false, an existing
	 * alias is refused rather than silently overwritten — moving inbound mail
	 * to a different mailbox should take saying so.
	 */
	repoint: z.boolean().optional(),
	/**
	 * The display name this address sends under. Absent leaves it not
	 * configured, which is the historical behaviour: the sending client's own
	 * display name is used. `""` configures it as blank, so the address goes
	 * out bare. Not trimmed — a name is text the operator typed, and trimming
	 * it here would make `" "` and `""` indistinguishable when they mean
	 * different things to `AliasDisplayName`.
	 */
	name: z.string().max(ALIAS_NAME_MAX_CHARS).optional(),
});

/**
 * The display-name update. `null` clears the name back to "not configured";
 * `""` configures it as blank. The key is required rather than optional
 * precisely so those two, and "no opinion", cannot be confused: a PATCH that
 * forgot to say what it wanted is a 400, not a silent no-op.
 */
const AliasNameBody = z.object({
	name: z.string().max(ALIAS_NAME_MAX_CHARS).nullable(),
});

const DraftBody = z.object({
	from: z.string().email().optional(),
	to: z.string().optional(),
	cc: z.string().optional(),
	bcc: z.string().optional(),
	subject: z.string().optional(),
	body: z.string(),
	in_reply_to: z.string().optional(),
	thread_id: z.string().optional(),
	draft_id: z.string().optional(),
});

// -- Helpers --------------------------------------------------------

function slugify(text: string) { // can return "" for non-alphanumeric input
	return text.toString().toLowerCase()
		.replace(/\s+/g, "-").replace(/[^\w-]+/g, "")
		.replace(/--+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
}

function intQuery(c: AppContext, key: string): number | undefined {
	const v = c.req.query(key);
	if (!v) return undefined;
	const n = Number(v);
	return Number.isNaN(n) ? undefined : n;
}

function boolQuery(c: AppContext, key: string): boolean | undefined {
	const v = c.req.query(key);
	if (v === undefined || v === "") return undefined;
	return v === "true" || v === "1";
}

// -- App & middleware -----------------------------------------------

const app = new Hono<MailboxContext>();
app.use("/api/*", cors({
	origin: (origin) => {
		// Same-origin requests have no Origin header — allow them.
		if (!origin) return origin;
		// In development, allow localhost for Vite dev server.
		try {
			const url = new URL(origin);
			if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return origin;
		} catch { /* invalid origin */ }
		// Block all other cross-origin requests. The app is served from the
		// same origin as the API, so legitimate browser requests never send
		// an Origin header. Returning undefined omits Access-Control-Allow-Origin.
		return undefined;
	},
}));
app.use("/api/v1/mailboxes/:mailboxId/*", requireMailbox);

// Manual feedback has a stricter boundary than the existing service APIs.
// JSON size is bounded while streaming, before parsing or schema validation.
async function readManualBody(request: Request): Promise<unknown> {
    if (!request.body) return null;
    const reader = request.body.getReader();
    const bytes = new Uint8Array(2048);
    let size = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (size + chunk.value.byteLength > bytes.length) { await reader.cancel(); return null; }
            bytes.set(chunk.value, size); size += chunk.value.byteLength;
        }
        const json = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,size));
        let depth=0, quoted=false, escaped=false;
        for (const char of json) {
            if (quoted) { if (escaped) escaped=false; else if (char==='\\') escaped=true; else if (char==='"') quoted=false; continue; }
            if (char==='"') quoted=true;
            if (char==='{' || char==='[') { if (++depth>4) return null; }
            if (char==='}' || char===']') depth--;
        }
        return JSON.parse(json);
    } catch { return null; }
}
app.get('/api/v1/mailboxes/:mailboxId/emails/:emailId/spam', async c => {
    const state = await c.var.mailboxStub.getSpamState(c.req.param('emailId'));
    return state ? c.json({...state, automaticQuarantine:c.env.MAIL_SCORING_MODE === 'filter'}) : c.json({error:'Not found'},404);
});
app.get('/api/v1/mailboxes/:mailboxId/sender-preference', async c => {
    const state = await c.var.mailboxStub.getSenderPreference(c.req.query('sender') ?? '');
    return state ? c.json(state) : c.json({error:'Invalid sender'},400);
});
app.post('/api/v1/mailboxes/:mailboxId/spam-feedback', async c => {
    const mailboxId = c.req.param('mailboxId');
    const authority = authorizeManualFeedback(c.req.raw, mailboxId, c.get('manualFeedbackHuman'));
    if (!authority) return c.json({error:'Explicit authenticated user action required'},403);
    const input = feedbackSchema.safeParse(await readManualBody(c.req.raw));
    if (!input.success) return c.json({error:'Invalid feedback'},400);
    const result = await toolMarkSpam(c.env,mailboxId,input.data,authority);
    return c.json(result,result.ok ? 200 : result.error === 'not_found' ? 404 : 409);
});
app.post('/api/v1/mailboxes/:mailboxId/sender-preference', async c => {
    const mailboxId = c.req.param('mailboxId');
    const authority = authorizeManualFeedback(c.req.raw, mailboxId, c.get('manualFeedbackHuman'));
    if (!authority) return c.json({error:'Explicit authenticated user action required'},403);
    const input = preferenceSchema.safeParse(await readManualBody(c.req.raw));
    if (!input.success) return c.json({error:'Invalid preference'},400);
    const result = await toolSetSenderPreference(c.env,mailboxId,input.data,authority);
    return c.json(result,result.ok ? 200 : result.error === 'not_found' ? 404 : 409);
});

// -- Config ---------------------------------------------------------

app.get("/api/v1/config", (c) => {
	const domainsRaw = c.env.DOMAINS || "";
	const domains = domainsRaw.split(",").map((d) => d.trim()).filter(Boolean);
	const emailAddresses = c.env.EMAIL_ADDRESSES ?? [];
	return c.json({ domains, emailAddresses });
});

// -- Mailboxes ------------------------------------------------------

app.get("/api/v1/mailboxes", async (c) => {
	const allMailboxes = await listMailboxes(c.env.BUCKET);
	return c.json(allMailboxes.map((m) => ({ ...m, name: m.id })));
});

app.post("/api/v1/mailboxes", async (c) => {
	const { name, settings, email: rawEmail } = CreateMailboxBody.parse(await c.req.json());
	const email = rawEmail.toLowerCase();
	const allowedAddresses = (c.env.EMAIL_ADDRESSES ?? []) as string[];
	if (allowedAddresses.length > 0 && !allowedAddresses.map((a) => a.toLowerCase()).includes(email)) {
		return c.json({ error: "Mailbox creation is restricted to configured EMAIL_ADDRESSES" }, 403);
	}
	const key = `mailboxes/${email}.json`;
	if (await c.env.BUCKET.head(key)) return c.json({ error: "Mailbox already exists" }, 409);
	// The other half of the alias collision check. `createAlias` refuses an
	// alias that shadows a mailbox; this refuses a mailbox that shadows an
	// alias. Only checking one direction leaves the other creation order
	// broken, and that order is the one that steals another mailbox's mail:
	// `resolveInboundDelivery` prefers a mailbox at the address over an alias
	// at it, so a mailbox created on top of a live alias silently diverts it.
	if (await isAlias(c.env, email)) {
		return c.json({ error: "That address is already an alias for another mailbox" }, 409);
	}
	const defaultSettings = { fromName: name, forwarding: { enabled: false, email: "" }, signature: { enabled: false, text: "" }, autoReply: { enabled: false, subject: "", message: "" } };
	const finalSettings = { ...defaultSettings, ...settings };
	await c.env.BUCKET.put(key, JSON.stringify(finalSettings));
	const stub = c.env.MAILBOX.get(c.env.MAILBOX.idFromName(email));
	await stub.getFolders();
	return c.json({ id: email, email, name, settings: finalSettings }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const obj = await c.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
	if (!obj) return c.json({ error: "Not found" }, 404);
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings: await obj.json() });
});

app.put("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const { settings } = (await c.req.json()) as { settings: Record<string, unknown> };
	const key = `mailboxes/${mailboxId}.json`;
	if (!(await c.env.BUCKET.head(key))) return c.json({ error: "Not found" }, 404);
	await c.env.BUCKET.put(key, JSON.stringify(settings));
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings });
});

app.delete("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const key = `mailboxes/${mailboxId}.json`;
	if (!(await c.env.BUCKET.head(key))) return c.json({ error: "Not found" }, 404);
	await c.env.BUCKET.delete(key); // TODO: also delete DO data and R2 attachment blobs
	return c.body(null, 204);
});

// -- Emails ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const folder = c.req.query("folder");
	const thread_id = c.req.query("thread_id");
	const threaded = boolQuery(c, "threaded");
	const page = intQuery(c, "page");
	const limit = intQuery(c, "limit");
	const sortColumn = c.req.query("sortColumn") as any;
	const sortDirection = c.req.query("sortDirection") as "ASC" | "DESC" | undefined;
	const stub = c.var.mailboxStub;

	if (threaded && folder) {
		return c.json(await (stub as any).getThreadedEmailPage({ folder, page, limit }));
	}
	const emails = await stub.getEmails({ folder, thread_id, page, limit, sortColumn, sortDirection });
	if (folder) {
		const totalCount = await stub.countEmails({ folder, thread_id });
		return c.json({ emails, totalCount });
	}
	return c.json(emails);
});

app.post("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const request = SendEmailRequestSchema.safeParse(await c.req.json());
	if (!request.success) return c.json({ error: request.error.issues[0].message }, 400);
	const body = request.data;
	const { to, cc, bcc, subject, html, text, attachments, in_reply_to, references, thread_id, from_name } = body;

	// Explicit string selections use the alias's current display name. A
	// missing or re-pointed alias must never fall back to the personal address.
	const selected = typeof body.from === "object" ? body.from.email : body.from;
	const identity = await resolveSelectedSender(c.env, c.var.mailboxStub, mailboxId, selected ?? mailboxId);
	if (!identity) {
		return c.json({ error: "From address is no longer available for this mailbox" }, 400);
	}
	const from = applySendAs(typeof body.from === "object" ? body.from : undefined, identity, from_name);

	let toStr: string, fromEmail: string, fromDomain: string;
	try {
		({ toStr, fromEmail, fromDomain } = await validateSenderWithAliases(
			c.env, to, from, mailboxId, [identity.address],
		));
	} catch (e) {
		if (e instanceof SenderValidationError) return c.json({ error: e.message }, 400);
		throw e;
	}

	const { messageId, outgoingMessageId } = generateMessageId(fromDomain);
	const stub = c.var.mailboxStub;
	const rateLimitError = await (stub as any).checkSendRateLimit();
	if (rateLimitError) return c.json({ error: rateLimitError }, 429);
	const attachmentData = await storeAttachments(c.env.BUCKET, messageId, attachments);
	const rawMimeResult = await buildAndStoreOutboundMime(c.env.BUCKET, mailboxId, messageId, {
		messageId: outgoingMessageId, from, to, cc, bcc, subject, html, text,
		inReplyTo: in_reply_to || null, references: references || [], attachments,
	});

	await stub.createEmail(Folders.SENT, {
		id: messageId, subject, sender: fromEmail, recipient: toStr,
		cc: cc ? (Array.isArray(cc) ? cc.join(", ") : cc).toLowerCase() : null,
		bcc: bcc ? (Array.isArray(bcc) ? bcc.join(", ") : bcc).toLowerCase() : null,
		date: new Date().toISOString(), body: html || text || "",
		in_reply_to: in_reply_to || null, email_references: references ? JSON.stringify(references) : null,
		thread_id: thread_id || in_reply_to || messageId, message_id: outgoingMessageId,
		raw_headers: JSON.stringify([
			{ key: "from", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
			{ key: "to", value: Array.isArray(to) ? to.join(", ") : to },
			...(cc ? [{ key: "cc", value: Array.isArray(cc) ? cc.join(", ") : cc }] : []),
			...(bcc ? [{ key: "bcc", value: Array.isArray(bcc) ? bcc.join(", ") : bcc }] : []),
			{ key: "subject", value: subject }, { key: "date", value: new Date().toISOString() },
			{ key: "message-id", value: `<${outgoingMessageId}>` },
		]),
		raw_key: rawMimeResult.raw_key, rfc822_size: rawMimeResult.rfc822_size,
		body_structure: rawMimeResult.body_structure,
	}, attachmentData);

	c.executionCtx.waitUntil(
		sendEmail(c.env.EMAIL, {
			to, cc, bcc, from, subject, html, text,
			attachments: attachments?.map((att) => ({ content: att.content, filename: att.filename, type: att.type, disposition: att.disposition || "attachment", contentId: att.contentId })),
			...(in_reply_to ? { headers: buildThreadingHeaders(in_reply_to, references || []) } : {}),
		}).catch(() => console.error("deferred_email_delivery_failed")),
	);
	return c.json({ id: messageId, status: "sent" }, 202);
});

app.post("/api/v1/mailboxes/:mailboxId/drafts", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const request = DraftBody.safeParse(await c.req.json());
	if (!request.success) return c.json({ error: request.error.issues[0].message }, 400);
	const { from, to, cc, bcc, subject, body, in_reply_to, thread_id, draft_id } = request.data;
	const sender = from?.toLowerCase() ?? mailboxId.toLowerCase();
	if (!await resolveSelectedSender(c.env, c.var.mailboxStub, mailboxId, sender)) {
		return c.json({ error: "From address is no longer available for this mailbox" }, 400);
	}
	const stub = c.var.mailboxStub;
	// not atomic — create-then-delete would be safer
	const replaced = draft_id ? await stub.deleteEmail(draft_id) : null;
	if (replaced && replaced.length > 0) await purgeR2Keys(c.env.BUCKET, replaced);
	const messageId = crypto.randomUUID();
	const now = new Date().toISOString();
	await stub.createEmail(Folders.DRAFT, {
		id: messageId, subject: subject || "", sender,
		recipient: (to || "").toLowerCase(), cc: cc?.toLowerCase() || null, bcc: bcc?.toLowerCase() || null,
		date: now, body, in_reply_to: in_reply_to || null, email_references: null,
		thread_id: thread_id || in_reply_to || messageId,
	}, []);
	return c.json({ id: messageId, status: "draft", subject: subject || "", recipient: to || "", date: now }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const email = await c.var.mailboxStub.getEmail(c.req.param("id")!, mailScope(c.req.query("scope")));
	if (!email) return c.json({ error: "Email not found" }, 404);
	return new Response(JSON.stringify(toClientEmail(email)), {
		headers: { "Content-Type": "application/json" },
	});
});

app.put("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const { read, starred } = (await c.req.json()) as { read?: boolean; starred?: boolean };
	// updateEmail echoes the row back through getEmail, so it needs the same
	// narrowing as the read below it.
	const email = await c.var.mailboxStub.updateEmail(c.req.param("id")!, { read, starred }, mailScope(c.req.query("scope")));
	return email ? c.json(toClientEmail(email)) : c.json({ error: "Email not found" }, 404);
});

/**
 * The SPA's delete. Hard delete, no Trash hop — that is a separate move.
 *
 * `deleteEmail` reports the R2 objects nothing references any more; this route
 * only has to purge them. It must not compute that list itself: an IMAP COPY
 * leaves two rows sharing one `raw_key`, so "this row is gone, therefore its
 * blob is garbage" is false, and acting on it here would leave the surviving
 * copy listed in the UI with no bytes behind it. `MailboxDO.#deleteEmailRows`
 * is the one place that decides, for this route and for EXPUNGE alike.
 */
app.delete("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const orphanedKeys = await c.var.mailboxStub.deleteEmail(c.req.param("id")!);
	if (orphanedKeys === null) return c.json({ error: "Not found" }, 404);
	// The row is already gone and committed, so a failed purge is a leaked R2
	// object and nothing worse. purgeR2Keys logs and swallows rather than
	// turning a delete the user can see succeeded into a 500.
	if (orphanedKeys.length > 0) await purgeR2Keys(c.env.BUCKET, orphanedKeys);
	return c.body(null, 204);
});

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/move", async (c: AppContext) => {
	const { folderId } = (await c.req.json()) as { folderId: string };
	const success = await c.var.mailboxStub.moveEmail(c.req.param("id")!, folderId);
	return success ? c.json({ status: "moved" }) : c.json({ error: "Folder not found" }, 400);
});

// -- Threads --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", async (c: AppContext) => {
	const emails = (await (c.var.mailboxStub as any).getThreadEmails(
		c.req.param("threadId")!, mailScope(c.req.query("scope")),
	)) as object[];
	return c.json(emails.map(toClientEmail));
});

app.post("/api/v1/mailboxes/:mailboxId/threads/:threadId/read", async (c: AppContext) => {
	await c.var.mailboxStub.markThreadRead(c.req.param("threadId")!, mailScope(c.req.query("scope")));
	return c.json({ status: "marked_read" });
});

// -- Reply / Forward ------------------------------------------------

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/reply", handleReplyEmail);
app.post("/api/v1/mailboxes/:mailboxId/emails/:id/forward", handleForwardEmail);

// -- Folders --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => c.json(await c.var.mailboxStub.getFolders()));

app.post("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const slug = slugify(name);
	if (!slug) return c.json({ error: "Folder name must contain alphanumeric characters" }, 400);
	const f = await c.var.mailboxStub.createFolder(slug, name);
	return f ? c.json(f, 201) : c.json({ error: "Folder with this name already exists" }, 409);
});

app.put("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const f = await c.var.mailboxStub.updateFolder(c.req.param("id")!, name);
	return f ? c.json(f) : c.json({ error: "Folder not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const ok = await c.var.mailboxStub.deleteFolder(c.req.param("id")!);
	return ok ? c.body(null, 204) : c.json({ error: "Folder not found or cannot be deleted" }, 400);
});

// -- App passwords --------------------------------------------------

/**
 * Credentials for mail clients. These three routes are the only way to mint an
 * app password without shell access, and they sit behind the same Cloudflare
 * Access boundary as the rest of `/api/v1` — deliberately no second auth
 * mechanism, because a credential-minting endpoint with its own bespoke auth is
 * exactly the kind of thing that ends up with a weaker check than everything
 * around it.
 *
 * The hash and salt never appear on this surface: `listAppPasswords` returns
 * `AppPasswordMetadata`, an explicit projection in workers/lib/credentials.ts
 * that omits both. The plaintext appears exactly once, in the 201 body of the
 * create call, and is never recoverable afterwards — nothing here logs it, and
 * `Cache-Control: no-store` keeps it out of any intermediary that might.
 */

app.get("/api/v1/mailboxes/:mailboxId/app-passwords", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	return c.json(await listAppPasswords(c.env, mailboxId));
});

app.post("/api/v1/mailboxes/:mailboxId/app-passwords", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const body = await c.req.json().catch(() => null);
	const parsed = AppPasswordBody.safeParse(body);
	if (!parsed.success) {
		return c.json({ error: "A label of 1-128 characters is required" }, 400);
	}
	const created = await createAppPassword(c.env, mailboxId, parsed.data.label);
	// 201 body carries the only copy of the plaintext that will ever exist.
	return c.json(created, 201, { "Cache-Control": "no-store" });
});

app.delete("/api/v1/mailboxes/:mailboxId/app-passwords/:id", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const revoked = await revokeAppPassword(c.env, mailboxId, c.req.param("id")!);
	return revoked ? c.body(null, 204) : c.json({ error: "App password not found" }, 404);
});

// -- Aliases --------------------------------------------------------

/**
 * Address aliases for a mailbox: extra addresses that deliver into it and that
 * it may send out as. The registry and the rules live in workers/lib/aliases.ts;
 * these three routes are only the HTTP shape over it.
 *
 * An alias is either a full address or a domain wildcard, `brian@`. The
 * wildcard spelling is the same string end to end — what the settings page
 * sends, what the record stores, what `:alias` carries back on PATCH and
 * DELETE — so nothing here has to know which kind it is holding. Only
 * `AliasAddress` above, which decides whether it is well-formed, and the
 * `mailbox-conflict` / `not-allowed` branches inside `createAlias`, which mean
 * different things for the two.
 *
 * They sit behind `requireMailbox` (so an unknown mailbox is a 404 before any
 * alias code runs) and, like everything else under `/api/v1`, behind the
 * Cloudflare Access boundary. There is no second auth mechanism here on
 * purpose — see the app-password block above for the same reasoning.
 */

app.get("/api/v1/mailboxes/:mailboxId/aliases", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	return c.json(await listAliases(c.env, mailboxId));
});

app.post("/api/v1/mailboxes/:mailboxId/aliases", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const body = await c.req.json().catch(() => null);
	const parsed = AliasBody.safeParse(body);
	if (!parsed.success) {
		return c.json(
			{ error: "A valid email address, or a wildcard like brian@, is required" },
			400,
		);
	}

	const result = await createAlias(c.env, parsed.data.address, mailboxId, {
		allowRepoint: parsed.data.repoint === true,
		...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
	});
	if (result.ok) return c.json(result.alias, 201);

	const status =
		result.reason === "invalid" || result.reason === "invalid-name" ? 400 :
		result.reason === "not-allowed" ? 403 :
		result.reason === "no-such-mailbox" ? 404 :
		409;
	return c.json({ error: result.message }, status);
});

/**
 * Set, change or clear an alias's display name.
 *
 * Separate from POST on purpose. `createAlias` refuses an address that already
 * exists unless the caller says `repoint`, because overwriting one moves
 * somebody's inbound mail. Naming an address does not move any mail, so
 * forcing it through that guard would mean the settings page had to ask for a
 * re-point in order to do something that is not one — and a UI that routinely
 * sends `repoint: true` is a UI that will eventually re-point by accident.
 */
app.patch("/api/v1/mailboxes/:mailboxId/aliases/:alias", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const alias = decodeURIComponent(c.req.param("alias")!);
	const body = await c.req.json().catch(() => null);
	const parsed = AliasNameBody.safeParse(body);
	if (!parsed.success) {
		return c.json(
			{ error: `"name" must be a string of at most ${ALIAS_NAME_MAX_CHARS} characters, or null` },
			400,
		);
	}

	const result = await setAliasName(c.env, alias, mailboxId, parsed.data.name);
	if (result.ok) return c.json(result.alias);
	return c.json({ error: result.message }, result.reason === "invalid-name" ? 400 : 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/aliases/:alias", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const alias = decodeURIComponent(c.req.param("alias")!);
	const removed = await deleteAlias(c.env, alias, mailboxId);
	return removed ? c.body(null, 204) : c.json({ error: "Alias not found" }, 404);
});

// -- Search ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/search", async (c: AppContext) => {
	const searchOpts: Record<string, unknown> = {
		query: c.req.query("query") || "", folder: c.req.query("folder"), from: c.req.query("from"),
		to: c.req.query("to"), subject: c.req.query("subject"), date_start: c.req.query("date_start"),
		date_end: c.req.query("date_end"), is_read: boolQuery(c, "is_read"),
		is_starred: boolQuery(c, "is_starred"), has_attachment: boolQuery(c, "has_attachment"),
	};
	const stub = c.var.mailboxStub as any;
	const emails = await stub.searchEmails({ ...searchOpts, page: intQuery(c, "page"), limit: intQuery(c, "limit") });
	const totalCount = await stub.countSearchResults(searchOpts);
	return c.json({ emails, totalCount });
});

// -- Attachments ----------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId", async (c: AppContext) => {
	const emailId = c.req.param("emailId")!;
	const attachmentId = c.req.param("attachmentId")!;
    if (!(await c.var.mailboxStub.getEmail(emailId, mailScope(c.req.query("scope"))))) return c.json({error:"Email not found"},404);
	const attachment = await c.var.mailboxStub.getAttachment(attachmentId);
	if (!attachment || attachment.email_id !== emailId) return c.json({ error: "Attachment not found" }, 404);
	const obj = await c.env.BUCKET.get(`attachments/${emailId}/${attachmentId}/${attachment.filename}`);
	if (!obj) return c.json({ error: "Attachment file not found" }, 404);
	const headers = new Headers();
	headers.set("Content-Type", attachment.mimetype);
	const sanitized = attachment.filename.replace(/[\x00-\x1f"\\]/g, "_");
	headers.set("Content-Disposition", `attachment; filename="${sanitized}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
	return new Response(obj.body, { headers });
});

// -- Receive inbound email ------------------------------------------

const MAX_EMAIL_SIZE = 25 * 1024 * 1024;

async function streamToArrayBuffer(stream: ReadableStream, streamSize: number) {
	if (streamSize > MAX_EMAIL_SIZE) throw new Error(`Email too large: ${streamSize} bytes exceeds ${MAX_EMAIL_SIZE} byte limit`);
	if (streamSize <= 0) throw new Error(`Invalid stream size: ${streamSize}`);
	const result = new Uint8Array(streamSize);
	let bytesRead = 0;
	const reader = stream.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (bytesRead + value.length > streamSize) { reader.cancel(); throw new Error(`Stream exceeds declared size`); }
		result.set(value, bytesRead);
		bytesRead += value.length;
	}
	return {raw:result, complete:bytesRead === streamSize};
}

/**
 * `to` is the SMTP envelope recipient — the address the message was actually
 * routed to. It is optional because tests construct this object by hand; the
 * runtime object Cloudflare hands the `email()` handler is a
 * `ForwardableEmailMessage` and always carries it. It is the first delivery
 * candidate because it is the only field that is right when the mailbox's
 * address appears nowhere in the headers, which is what a Bcc is.
 */
type InboundEvent = { raw: ReadableStream; rawSize: number; to?: string; from?: string };

/**
 * What `receiveEmail` decided to do with a message.
 *
 * The decision is returned rather than acted on because acting on it means
 * calling `ForwardableEmailMessage.setReject`, a Cloudflare-specific side
 * effect that only the `email()` handler in workers/app.ts is in a position to
 * perform. Keeping it out of here leaves `receiveEmail` callable from a test
 * with a plain object, and leaves exactly one place that turns a decision into
 * an SMTP response.
 *
 * Note what is *not* in this union: an internal failure. An R2 outage, a
 * Durable Object error or a bug still throws, because a permanent SMTP
 * rejection would destroy mail that is perfectly deliverable once the fault
 * clears. See the `email()` handler for what throwing gets us.
 */
export type InboundDisposition =
	| { status: "delivered"; mailboxId: string; emailId: string }
	| { status: "rejected"; reason: string };

/**
 * The reason strings handed to `setReject`, which puts them into the SMTP
 * response sent back to the connecting server.
 *
 * These are **fixed constants with nothing interpolated into them**. Echoing
 * the rejected recipient is conventional in SMTP ("<addr>... User unknown"),
 * but that address arrives from the envelope or the message headers — attacker
 * controlled, in a message we have already decided not to accept — and putting
 * it into a protocol response is how you get header injection. There is no
 * value in the echo that is worth building a sanitiser to earn: the sending
 * server already knows which recipient it offered, and its bounce names the
 * address for the human either way.
 *
 * Keep them single-line, ASCII, and short. Nothing here may contain CR or LF.
 *
 * ## What the sender actually sees, observed
 *
 * The docs do not say which SMTP code `setReject` emits, so this does not
 * prefix one. Verified against a live send from Gmail to an address with no
 * mailbox: the runtime wraps the reason and answers
 *
 *     555 5.7.1 User unknown
 *
 * and Gmail reports "Address not found ... the address couldn't be found, or
 * is unable to receive mail". So the reason string is what the human ends up
 * reading, second-hand, in a bounce. That is the reason to keep it the
 * conventional wording rather than something this app invented.
 *
 * Note 555 5.7.1 rather than the 550 5.1.1 a mail server would classically
 * return for an unknown mailbox. Both are permanent, so the sending side
 * bounces either way, but do not write 550 into docs or tests from memory:
 * the code is Cloudflare's to choose, not this Worker's.
 */
export const REJECT_REASONS = {
	/** No recipient on the message resolves to a mailbox or alias we hold. */
	unknownRecipient: "User unknown",
	/** Structurally unusable: no To header, or a zero/negative body size. */
	malformed: "Invalid message: no usable recipient address",
	/**
	 * Over MAX_EMAIL_SIZE. Retrying an oversize message never helps, so this is
	 * a permanent reject. Mostly a backstop: Cloudflare rejects anything past
	 * its own inbound size limit during SMTP receipt, before this Worker runs.
	 */
	tooLarge: "Message too large",
} as const;

async function receiveEmail(
	event: InboundEvent,
	env: Env,
	_ctx: ExecutionContext,
): Promise<InboundDisposition> {
	// Size is checked here rather than left to streamToArrayBuffer's throw so
	// that it becomes a permanent reject: no number of retries shrinks a
	// message. streamToArrayBuffer keeps its own guards as a backstop.
	if (event.rawSize > MAX_EMAIL_SIZE) {
		console.log(`Rejecting email: ${event.rawSize} bytes exceeds the ${MAX_EMAIL_SIZE} byte limit.`);
		return { status: "rejected", reason: REJECT_REASONS.tooLarge };
	}
	if (event.rawSize <= 0) {
		console.log(`Rejecting email: invalid declared size ${event.rawSize}.`);
		return { status: "rejected", reason: REJECT_REASONS.malformed };
	}

	const {raw:rawEmail, complete:rawComplete} = await streamToArrayBuffer(event.raw, event.rawSize);
	const scoringEnabled = env.MAIL_SCORING_MODE === "shadow" || env.MAIL_SCORING_MODE === "filter";
	const rawInspectable = scoringEnabled && inspectableRaw(rawEmail, rawComplete);
	const parsedEmail = await new PostalMime().parse(rawEmail);

	if (!parsedEmail.to?.length || !parsedEmail.to[0].address) {
		console.log("Rejecting email: empty To header.");
		return { status: "rejected", reason: REJECT_REASONS.malformed };
	}

	const allowedAddresses = ((env.EMAIL_ADDRESSES ?? []) as string[]).map((a) => a.toLowerCase());
	const allRecipients = parsedEmail.to.map((t) => t.address?.toLowerCase()).filter(Boolean) as string[];
	const ccRecipients = (parsedEmail.cc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];
	const bccRecipients = (parsedEmail.bcc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];

	// Envelope recipient first, then the header To addresses in order. See
	// `resolveInboundDelivery` for why the envelope has to lead — and why each
	// candidate carries where it came from: a domain wildcard may match the
	// envelope recipient, which Cloudflare routed here, and never a header
	// `To:`, which the sender wrote. No envelope recipient means no envelope
	// candidate, so nothing a wildcard can match.
	let candidates: DeliveryCandidate[] = [
		...(event.to
			? [{ address: normalizeAddress(event.to), source: "envelope" } as const]
			: []),
		...allRecipients.map(
			(address): DeliveryCandidate => ({ address, source: "header" }),
		),
	];
	// Every candidate is filtered, not just the first: a message naming several
	// recipients is accepted as long as one of them is ours, and only rejected
	// when none is.
	if (allowedAddresses.length > 0) {
		candidates = candidates.filter((c) => allowedAddresses.includes(c.address));
		if (candidates.length === 0) {
			console.log("Rejecting email: no recipient matches EMAIL_ADDRESSES.");
			return { status: "rejected", reason: REJECT_REASONS.unknownRecipient };
		}
	}
	if (candidates.length === 0) {
		console.log("Rejecting email: no valid recipient address.");
		return { status: "rejected", reason: REJECT_REASONS.malformed };
	}

	// A recipient with no mailbox of its own may still be an alias for one.
	// Before this, any such message was logged and dropped — a mailbox with
	// `info@` pointed at it received nothing, silently.
	//
	// `resolveInboundDelivery` walks every candidate, so a null here means not
	// one of them resolved. That is the whole precondition for rejecting: the
	// domain now has a catch-all routing rule, so a typo'd or nonexistent
	// address reaches this Worker, and accepting-then-discarding it would leave
	// the sender believing the mail arrived.
	const delivery = await resolveInboundDelivery(env, candidates);
	if (!delivery) {
		console.log("Rejecting email: no mailbox or alias matches any recipient.");
		return { status: "rejected", reason: REJECT_REASONS.unknownRecipient };
	}
	const { mailboxId, deliveredTo } = delivery;

	const messageId = crypto.randomUUID();

	const stub = env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));

	const attachmentData: StoredAttachment[] = [];
	if (parsedEmail.attachments) {
		for (const att of parsedEmail.attachments) {
			const attId = crypto.randomUUID();
			const filename = (att.filename || "untitled").replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_");
			await env.BUCKET.put(`attachments/${messageId}/${attId}/${filename}`, att.content);
			attachmentData.push({ id: attId, email_id: messageId, filename, mimetype: att.mimeType,
				size: typeof att.content === "string" ? att.content.length : att.content.byteLength,
				content_id: att.contentId || null, disposition: att.disposition || "attachment" });
		}
	}

	const extractMsgId = (s: string) => { const m = s.match(/<([^>]+)>/); return m ? m[1] : s.trim().split(/\s+/)[0]; };
	const inReplyTo = parsedEmail.inReplyTo ? extractMsgId(parsedEmail.inReplyTo) : null;
	const emailReferences = parsedEmail.references ? parsedEmail.references.split(/\s+/).filter(Boolean).map(extractMsgId) : [];
	let threadId = emailReferences[0] || inReplyTo || messageId;

	if (!inReplyTo && emailReferences.length === 0) {
		const subjectThread = await (stub as any).findThreadBySubject(parsedEmail.subject || "", parsedEmail.from?.address || undefined);
		if (subjectThread) threadId = subjectThread;
	}

	const originalMessageId = parsedEmail.messageId ? extractMsgId(parsedEmail.messageId) : null;

	// Store the raw bytes exactly as received, byte-for-byte, so the message
	// is readable over IMAP. A storage hiccup must never bounce or drop mail:
	// storeRawMime never throws, and falls back to raw_key: null on failure.
	const rawMimeResult = await storeRawMime(env.BUCKET, mailboxId, messageId, rawEmail);

	/**
	 * `delivered_to` records which of this mailbox's addresses the message
	 * actually arrived at, and it is captured here because here is the only
	 * place that knows. `recipient` below is every To address joined with
	 * commas: a message can name several of this mailbox's aliases at once,
	 * can reach it by Bcc with none of its addresses in the headers, or can
	 * come via a list that rewrote them. Deriving the routing address from
	 * that string later is a heuristic, and it guesses wrong in exactly the
	 * multi-alias cases aliases exist for.
	 *
	 * Migration 11 added the column and `MailboxDO.createEmail` now inserts
	 * it. The reply and forward routes read it back to pick the sending
	 * address automatically — but they re-resolve it against the alias
	 * registry first (`resolveReplyFrom` in workers/lib/email-helpers.ts),
	 * because an alias can be deleted or re-pointed long after the message
	 * that named it arrived.
	 */
	const inboundRow = {
		id: messageId, subject: parsedEmail.subject || "",
		sender: (parsedEmail.from?.address || "").toLowerCase(), recipient: allRecipients.join(", "),
		cc: ccRecipients.join(", ") || null, bcc: bccRecipients.join(", ") || null,
		date: new Date().toISOString(), // uses receive time, not the email's Date header
		body: parsedEmail.html || parsedEmail.text || "",
		in_reply_to: inReplyTo, email_references: emailReferences.length > 0 ? JSON.stringify(emailReferences) : null,
		thread_id: threadId, message_id: originalMessageId, raw_headers: JSON.stringify(parsedEmail.headers),
		raw_key: rawMimeResult.raw_key, rfc822_size: rawMimeResult.rfc822_size,
		body_structure: rawMimeResult.body_structure,
		delivered_to: deliveredTo,
	};
	let preference: "allow" | "block" | "none" | undefined;
    if (scoringEnabled && rawInspectable) {
        try { preference = (await stub.getSenderPreference(parsedEmail.from?.address ?? ''))?.preference; }
        catch { /* Preference lookup failure remains unknown; preserve delivery. */ }
    }
    const assessment = await assessArrival(env, parsedEmail, rawInspectable, event.from, preference);
	const folder = env.MAIL_SCORING_MODE === "filter" && shouldQuarantine(assessment, preference) ? Folders.SPAM : Folders.INBOX;
	await stub.createEmail(folder, inboundRow, attachmentData, assessment);

	return { status: "delivered", mailboxId, emailId: messageId };
}

/**
 * The inbound entry point: run `receiveEmail` and turn its decision into an
 * SMTP response.
 *
 * This lives here rather than inline in workers/app.ts so it can be tested.
 * workers/app.ts imports the React Router server build through a Vite virtual
 * module that does not exist outside a `react-router build`, so nothing in the
 * test run can import it; this module is already imported by the inbound tests.
 *
 * The parameter is narrowed to the four members it actually uses so a test can
 * pass a stand-in with a `setReject` spy. A real `ForwardableEmailMessage`
 * satisfies it.
 */
export async function handleInboundEmail(
	message: Pick<ForwardableEmailMessage, "raw" | "rawSize" | "to" | "setReject"> & Partial<Pick<ForwardableEmailMessage, "from">>,
	env: Env,
	ctx: ExecutionContext,
): Promise<InboundDisposition> {
	const result = await receiveEmail(message, env, ctx);
	if (result.status === "rejected") {
		message.setReject(result.reason);
	}
	return result;
}

export { app, receiveEmail };

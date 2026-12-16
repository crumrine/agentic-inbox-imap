// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { MailScope } from "shared/mail-scope";
import type {
	Alias,
	AppPassword,
	CreatedAppPassword,
	Email,
	Folder,
	Mailbox,
} from "~/types";

const REQUEST_TIMEOUT_MS = 30_000;

export class ApiError extends Error {
	status: number;
	body: Record<string, unknown>;

	constructor(status: number, body: Record<string, unknown>) {
		super((body.error as string) || `Request failed: ${status}`);
		this.name = "ApiError";
		this.status = status;
		this.body = body;
	}
}

async function request<T>(
	url: string,
	options: RequestInit = {},
): Promise<T> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	// Combine caller signal (e.g. TanStack Query abort) with our timeout signal
	const signal = options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal;

	try {
		const res = await fetch(url, {
			...options,
			signal,
			headers: {
				"Content-Type": "application/json",
				...(options.headers as Record<string, string>),
			},
		});

		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			throw new ApiError(res.status, body as Record<string, unknown>);
		}

		if (res.status === 204) return undefined as T;

		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			return res.json() as Promise<T>;
		}
		return res.blob() as unknown as T;
	} finally {
		clearTimeout(timeout);
	}
}

function get<T>(url: string, opts?: { params?: Record<string, string>; responseType?: string; signal?: AbortSignal }) {
	const query = opts?.params ? `?${new URLSearchParams(opts.params)}` : "";
	return request<T>(`${url}${query}`, {
		method: "GET",
		signal: opts?.signal,
		...(opts?.responseType === "blob" ? { headers: { Accept: "*/*" } } : {}),
	});
}

function post<T>(url: string, body?: unknown, opts?: { signal?: AbortSignal }) {
	return request<T>(url, {
		method: "POST",
		signal: opts?.signal,
		body: body != null ? JSON.stringify(body) : undefined,
	});
}

function put<T>(url: string, body?: unknown) {
	return request<T>(url, {
		method: "PUT",
		body: body != null ? JSON.stringify(body) : undefined,
	});
}

function patch<T>(url: string, body?: unknown) {
	return request<T>(url, {
		method: "PATCH",
		body: body != null ? JSON.stringify(body) : undefined,
	});
}

function del<T>(url: string) {
	return request<T>(url, { method: "DELETE" });
}

// ---------- Typed response shapes ----------

interface EmailListResponse {
	emails: Email[];
	totalCount: number;
}

// ---------- API client ----------

const api = {
    spamState: (mailboxId: string, id: string) => get<unknown>(`/api/v1/mailboxes/${mailboxId}/emails/${id}/spam`),
    senderPreference: (mailboxId: string, sender: string) => get<{preference:string;revision:number}>(`/api/v1/mailboxes/${mailboxId}/sender-preference`, {params:{sender}}),
    manualAction: (mailboxId: string, action: 'spam-feedback' | 'sender-preference', body: unknown) => request(`/api/v1/mailboxes/${mailboxId}/${action}`, {
        method:'POST', headers:{'x-inbox-manual-action':'1'}, body:JSON.stringify(body),
    }),
	// Config
	getConfig: () =>
		get<{ domains: string[]; emailAddresses: string[] }>("/api/v1/config"),

	// Mailboxes
	listMailboxes: () => get<Mailbox[]>("/api/v1/mailboxes"),
	createMailbox: (email: string, name: string, settings?: unknown) =>
		post<Mailbox>("/api/v1/mailboxes", { email, name, settings }),
	getMailbox: (mailboxId: string) =>
		get<Mailbox>(`/api/v1/mailboxes/${mailboxId}`),
	updateMailbox: (mailboxId: string, settings: unknown) =>
		put<Mailbox>(`/api/v1/mailboxes/${mailboxId}`, { settings }),
	deleteMailbox: (mailboxId: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}`),

	// Emails
	listEmails: (mailboxId: string, params: Record<string, string>, opts?: { signal?: AbortSignal }) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/emails`, { params, signal: opts?.signal }),
	sendEmail: (mailboxId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails`, email),
	getEmail: (mailboxId: string, id: string, opts?: { signal?: AbortSignal; scope?: MailScope }) =>
		get<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`, { signal: opts?.signal, params:{scope:opts?.scope ?? "normal"} }),
	updateEmail: (mailboxId: string, id: string, data: unknown, scope: MailScope = "normal") =>
		put<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}?scope=${scope}`, data),
	deleteEmail: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`),
	moveEmail: (mailboxId: string, id: string, folderId: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${id}/move`, { folderId }),
	getThread: (mailboxId: string, threadId: string, opts?: { signal?: AbortSignal; scope?: MailScope }) =>
		get<Email[]>(`/api/v1/mailboxes/${mailboxId}/threads/${encodeURIComponent(threadId)}`, { signal: opts?.signal, params:{scope:opts?.scope ?? "normal"} }),
	markThreadRead: (mailboxId: string, threadId: string, scope: MailScope = "normal") =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/threads/${encodeURIComponent(threadId)}/read?scope=${scope}`),
	getAttachment: (mailboxId: string, emailId: string, attachmentId: string) =>
		get<Blob>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/attachments/${attachmentId}`, { responseType: "blob" }),
	saveDraft: (
		mailboxId: string,
		draft: {
			from?: string;
			to?: string;
			cc?: string;
			bcc?: string;
			subject?: string;
			body: string;
			in_reply_to?: string;
			thread_id?: string;
			draft_id?: string;
		},
	) => post<{ draft_id: string }>(`/api/v1/mailboxes/${mailboxId}/drafts`, draft),
	replyToEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/reply`, email),
	forwardEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/forward`, email),

	// Folders
	listFolders: (mailboxId: string) =>
		get<Folder[]>(`/api/v1/mailboxes/${mailboxId}/folders`),
	createFolder: (mailboxId: string, name: string) =>
		post<Folder>(`/api/v1/mailboxes/${mailboxId}/folders`, { name }),
	updateFolder: (mailboxId: string, id: string, name: string) =>
		put<Folder>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`, { name }),
	deleteFolder: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`),

	// App passwords
	//
	// createAppPassword resolves with the one and only copy of the plaintext.
	// Callers must hand it straight to the UI that displays it and drop it on
	// dismissal — see app/queries/app-passwords.ts, which deliberately keeps it
	// out of the TanStack cache.
	listAppPasswords: (mailboxId: string) =>
		get<AppPassword[]>(`/api/v1/mailboxes/${mailboxId}/app-passwords`),
	createAppPassword: (mailboxId: string, label: string) =>
		post<CreatedAppPassword>(`/api/v1/mailboxes/${mailboxId}/app-passwords`, { label }),
	revokeAppPassword: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/app-passwords/${id}`),

	// Aliases
	listAliases: (mailboxId: string) =>
		get<Alias[]>(`/api/v1/mailboxes/${mailboxId}/aliases`),
	createAlias: (mailboxId: string, address: string, name?: string) =>
		post<Alias>(`/api/v1/mailboxes/${mailboxId}/aliases`, {
			address,
			...(name !== undefined ? { name } : {}),
		}),
	// `null` clears the display name back to "not configured"; `""` sets it to
	// blank, which is a different thing — see the `Alias` type.
	setAliasName: (mailboxId: string, address: string, name: string | null) =>
		patch<Alias>(
			`/api/v1/mailboxes/${mailboxId}/aliases/${encodeURIComponent(address)}`,
			{ name },
		),
	deleteAlias: (mailboxId: string, address: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/aliases/${encodeURIComponent(address)}`),

	// Search
	searchEmails: (mailboxId: string, params: Record<string, string>, opts?: { signal?: AbortSignal }) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/search`, { params, signal: opts?.signal }),
};

export default api;

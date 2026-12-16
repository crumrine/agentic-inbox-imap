// Copyright (c) 2026 Brian Crumrine
// SPDX-License-Identifier: Apache-2.0

import { useAliases } from "~/queries/aliases";

export default function ComposeFrom({ mailbox, value, onChange }: {
	mailbox: string;
	value: string;
	onChange: (address: string) => void;
}) {
	const { data, isError } = useAliases(mailbox);
	const aliases = data ?? [];
	const selected = value || mailbox;
	const exact = selected === mailbox || aliases.some(a => a.address === selected && !selected.endsWith("@"));
	const wildcard = !exact && aliases.find(a => a.address.endsWith("@") && selected.startsWith(a.address));
	const control = "min-w-0 flex-1 rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 text-kumo-default";

	return (
		<div className="space-y-1 text-sm">
			<div className="flex items-center gap-2">
				<span className="w-14 shrink-0 font-medium text-kumo-subtle">From</span>
				<select
					aria-label="From"
					value={wildcard ? wildcard.address : selected}
					onChange={event => onChange(event.target.value)}
					className={control}
				>
					<option value={mailbox}>{mailbox}</option>
					{!exact && !wildcard && (
						<option value={selected} disabled>{selected}{data ? " (unavailable)" : ""}</option>
					)}
					{aliases.map(({ address, name }) => (
						<option key={address} value={address}>
							{address.endsWith("@") ? address + "…" : name ? `${name} <${address}>` : address}
						</option>
					))}
				</select>
			</div>
			{wildcard && (
				<div className="ml-16">
					<label className="flex items-center gap-1">
						{wildcard.address}
						<input
							aria-label="Sending domain"
							required
							autoCapitalize="none"
							placeholder="example.com"
							className={control}
							value={selected.slice(wildcard.address.length)}
							onChange={event => onChange(wildcard.address + event.target.value.trim().toLowerCase())}
						/>
					</label>
					<p className="mt-1 text-xs text-kumo-subtle">Use an address that has received mail here.</p>
				</div>
			)}
			{isError && <span role="alert">Couldn’t load aliases</span>}
		</div>
	);
}

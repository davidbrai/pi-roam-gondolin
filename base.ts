// What a sandbox runs when it isn't the plugin's own image: a base disk. Server code only (another plugin's too, through
// `badlogic-gondolin/base`): nobody picks one in a form, and no agent's tool names one.
//
// A base is a disk Gondolin saved (`vm.checkpoint(<file>)`) with everything its sandboxes should find installed. A
// sandbox's first start, and each after a reset, copies it, so no sandbox writes to it. Replace it by renaming a new
// file over it: sandboxes with a disk keep theirs. The base's image must stay in Gondolin's store.

import {
	bool,
	type FacetHost,
	keyed,
	map,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { FullPath, SandboxId } from "./contract.ts";
import { gondolinPlugin } from "./plugin.ts";

/**
 * A base disk: its file on This device, the guest account its sandboxes work as (`null`: root), and environment
 * variables on top of the plugin's own. An account other than root needs its `HOME` there, where commands also start.
 * `readOnly`: from the allowed hosts its sandboxes only read (GET, HEAD, and what git fetches), for one that works on
 * strangers' words; left out, they may send too.
 */
export const SandboxBase = obj({
	disk: FullPath,
	user: union([str({ min: 1, max: 32, pattern: "^[a-z_][a-z0-9_-]*$" }), nul()]),
	env: map(str({ max: 4096 })),
	readOnly: opt(bool()),
});

/** A base disk (see `SandboxBase`). */
export type SandboxBase = {
	readonly disk: string;
	readonly user: string | null;
	readonly env: Readonly<Record<string, string>>;
	readonly readOnly?: boolean;
};

const Kept = obj({ base: union([SandboxBase, nul()]) });

/** Each sandbox's base, kept; `null`: the plugin's image. */
const Bases = gondolinPlugin.document("bases", {
	schema: Kept,
	// Version 2 adds `readOnly`, left out before.
	version: 2,
	migrate: (old) => old as Static<typeof Kept>,
	keyed: true,
	persist: true,
	initial: () => ({ base: null }),
	checkpointWhen: () => true,
});

/** The sandboxes' base disks. */
export const SandboxBases = gondolinPlugin.local("bases", {
	version: 1,
	params: {},
	members: {
		/** Sandbox `key`'s base. */
		bases: keyed(Kept),
		/** Gives sandbox `sandbox` base `base`: before its first start, or it holds from the next reset. */
		set: method(obj({ sandbox: SandboxId, base: SandboxBase })),
		/** Removes what is kept for sandbox `sandbox`. Safe to repeat. */
		clear: method(obj({ sandbox: SandboxId })),
	},
});

/** Serves `SandboxBases` on `host`. */
export function serveBases(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SandboxBases, (_params, self) => {
		const bases = self.document(Bases);
		return {
			bases,
			set: async ({ sandbox, base }, ctx) => {
				await bases.change(sandbox, (draft) => Object.assign(draft, structuredClone({ base })), ctx);
				return null;
			},
			clear: async ({ sandbox }, ctx) => {
				await bases.retire(sandbox, ctx);
				return null;
			},
		};
	});
}

// A sandbox's base disk: its first start copies it and makes no disk of the plugin's image, its programs run as the
// base's account, and a new base reaches it at a reset only (a stand-in VM records what it is asked).
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { VMOptions } from "@earendil-works/gondolin";
import * as gondolin from "@earendil-works/gondolin";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { type SandboxBase, SandboxBases } from "../base.ts";
import { DEFAULT_SETTINGS, type SandboxId } from "../contract.ts";
import { stagedDaemon } from "../daemon.ts";
import { type Gondolin, Sandboxes } from "../sandboxes.ts";
import { mirrored } from "./mirror.ts";

const IMAGE = "11111111-1111-5111-8111-111111111111";

let root: string;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "gondolin-base-test-"));
});
after(() => rm(root, { recursive: true, force: true }));

/** A base disk file holding `text`, put in the place of the one at `file`. */
async function writeBase(file: string, text: string, image = IMAGE): Promise<void> {
	await writeFile(`${file}.new`, text);
	gondolin.VmCheckpoint.writeTrailer(`${file}.new`, {
		version: 1,
		name: "base",
		createdAt: "",
		diskFile: "",
		guestAssetBuildId: image,
	} as never);
	await rename(`${file}.new`, file);
}

function world(folder: string) {
	const created: VMOptions[] = [];
	const ran: { argv: string[]; cwd?: string; env?: Record<string, string> }[] = [];
	const fetched: string[] = [];
	const stand = {
		...gondolin,
		VM: {
			create: async (options: VMOptions) => {
				created.push(options);
				return {
					start: async () => {},
					close: async () => {},
					checkpoint: (path: string) => writeFile(path, "from the image"),
					exec: async (argv: string[], options: { cwd?: string; env?: Record<string, string> }) => {
						ran.push({ argv, ...options });
						return { exitCode: 0, stdout: "", stderr: "" };
					},
				};
			},
		},
		resolveImageSelector: (id: string) => {
			if (id !== IMAGE && id !== "image") throw new Error("not in the store");
			return { buildId: id };
		},
	} as unknown as Gondolin;
	const sandboxes = new Sandboxes({
		gondolin: stand,
		root: folder,
		backend: () => ({ vmm: "krun", problem: undefined }),
		image: {
			ensure: async () => {
				fetched.push("image");
				return "image";
			},
		},
		daemonFolder: async () => folder,
		onState: () => {},
		problemOf: (error) => ({ message: { namespace: "test", key: "failed", params: [] }, details: String(error) }),
	});
	const spec = (base?: SandboxBase) => async () => ({
		settings: DEFAULT_SETTINGS,
		mounts: [],
		secrets: {},
		label: "test",
		...(base === undefined ? {} : { base }),
	});
	const disk = (sandbox: string) => readFile(join(folder, "sandboxes", sandbox, "disk.qcow2"), "utf8");
	return { folder, sandboxes, created, ran, fetched, spec, disk };
}

it("starts from its own copy of the base, kept across starts, with a new base only after a reset", async () => {
	const w = world(await mkdtemp(join(root, "w-")));
	const file = join(root, "base.qcow2");
	await writeBase(file, "first");
	const base: SandboxBase = { disk: file, user: null, env: {} };
	await w.sandboxes.start("one", w.spec(base));
	assert.deepEqual(w.fetched, [], "the plugin's image isn't fetched");
	assert.equal(w.created.length, 1, "no VM makes the disk");
	assert.equal(w.created[0]!.sandbox?.imagePath, IMAGE);
	assert.match(await w.disk("one"), /^first/);
	// What a sandbox writes stays its own.
	await appendFile(join(root, w.created[0]!.sandbox!.rootDiskPath!.slice(root.length)), "mine");
	assert.doesNotMatch(await readFile(file, "utf8"), /mine/);
	await writeBase(file, "second");
	await w.sandboxes.stop("one");
	await w.sandboxes.start("one", w.spec(base));
	assert.match(await w.disk("one"), /^first[\s\S]*mine$/);
	await w.sandboxes.reset("one");
	await w.sandboxes.start("one", w.spec(base));
	assert.match(await w.disk("one"), /^second/);
	await w.sandboxes.close();
});

it("runs programs as the base's account with its environment, and as root in the plugin's image", async () => {
	const w = world(await mkdtemp(join(root, "w-")));
	const file = join(root, "account.qcow2");
	await writeBase(file, "disk");
	await w.sandboxes.run("node", w.spec({ disk: file, user: "node", env: { HOME: "/home/node", A: "1" } }), "id");
	await w.sandboxes.run("root", w.spec(), "id");
	await w.sandboxes.close();
	const [node, plain] = w.ran.filter(({ argv }) => argv.includes("id"));
	assert.deepEqual(node!.argv, ["runuser", "-u", "node", "--", "/bin/bash", "-lc", "id"]);
	assert.equal(node!.cwd, "/home/node");
	assert.equal(node!.env!.USER, "node");
	assert.equal(node!.env!.A, "1");
	assert.deepEqual(plain!.argv, ["/bin/bash", "-lc", "id"]);
	assert.equal(plain!.cwd, "/root");
	assert.equal(plain!.env!.USER, "root");
	assert.equal(await w.disk("root"), "from the image");
});

it("stages the daemon where any guest account can run it, in a folder made private earlier too", async () => {
	const folder = join(root, "daemon");
	await mkdir(folder, { mode: 0o700 });
	await writeFile(join(root, "pi-env"), "daemon");
	await stagedDaemon(join(root, "pi-env"), folder);
	assert.equal((await stat(folder)).mode & 0o777, 0o755);
	assert.equal((await stat(join(folder, "pi-env"))).mode & 0o777, 0o755);
});

it("lets a read-only base's sandboxes read and fetch, and send nothing", async () => {
	const w = world(await mkdtemp(join(root, "w-")));
	const file = join(root, "reads.qcow2");
	await writeBase(file, "disk");
	await w.sandboxes.start("reads", w.spec({ disk: file, user: null, env: {}, readOnly: true }));
	await w.sandboxes.start("sends", w.spec({ disk: file, user: null, env: {} }));
	await w.sandboxes.close();
	const allowed = (at: number, method: string, url: string) =>
		w.created[at]!.httpHooks!.isRequestAllowed!(new Request(url, { method }));
	const repo = "https://github.com/a/b";
	assert.equal(await allowed(0, "GET", repo), true);
	assert.equal(await allowed(0, "POST", `${repo}.git/git-upload-pack`), true);
	assert.equal(await allowed(0, "POST", `${repo}.git/git-receive-pack`), false);
	assert.equal(await allowed(0, "POST", "https://openrouter.ai/x/git-upload-pack"), false);
	assert.equal(await allowed(0, "POST", "https://api.github.com/gists"), false);
	assert.equal(w.created[0]!.allowWebSockets, false);
	assert.equal(await allowed(1, "POST", "https://api.github.com/gists"), true);
	assert.equal(w.created[1]!.allowWebSockets, undefined);
});

it("refuses a base that is missing or whose image is gone, leaving no disk", async () => {
	const w = world(await mkdtemp(join(root, "w-")));
	const base = { user: null, env: {} };
	await assert.rejects(w.sandboxes.start("a", w.spec({ ...base, disk: join(root, "none.qcow2") })), /ENOENT/);
	const file = join(root, "gone.qcow2");
	await writeBase(file, "disk", "22222222-2222-5222-8222-222222222222");
	await assert.rejects(w.sandboxes.start("b", w.spec({ ...base, disk: file })), /isn't in Gondolin's store/);
	await assert.rejects(w.disk("b"), /ENOENT/);
	assert.deepEqual(await readdir(join(w.folder, "sandboxes", "b")), [], "no half-made copy stays");
	await w.sandboxes.close();
});

it("keeps a sandbox's base on the server until it is cleared", async () => {
	const mirror = await mirrored(fileURLToPath(new URL("../", import.meta.url)));
	let t: TestServer | undefined;
	try {
		t = await testServer({ plugins: [mirror.dir] }, context);
		await t.host.root(async (ctx) => {
			const bases = await ctx.get(SandboxBases, {});
			const sandbox = "one" as SandboxId;
			const base = { disk: "/base.qcow2", user: "node", env: { HOME: "/home/node" } };
			assert.equal((await bases.bases.get(sandbox, ctx))?.base ?? null, null);
			await bases.set({ sandbox, base }, ctx);
			assert.deepEqual((await bases.bases.get(sandbox, ctx))?.base, base);
			await bases.clear({ sandbox }, ctx);
			assert.equal((await bases.bases.get(sandbox, ctx))?.base ?? null, null);
		}, context);
	} finally {
		await t?.close(context);
		await mirror.remove();
	}
});

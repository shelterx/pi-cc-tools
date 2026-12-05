import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

// pi resolves a tool name to a single owner, so another extension that routes the built-ins
// (pi-remote-shell, the ssh and gondolin examples) takes the tool away from this package. Drawing
// must therefore not depend on owning them: the seven renderers go to registerToolRenderer, and the
// details their execute() wrappers used to build (write/edit diffs, bash file-edit rows) are
// attached from the tool_call/tool_result events instead.
const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
initTheme("dark", false);

const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

const registered: any[] = [];
const resolvers: Array<(name: string, next: () => unknown) => any> = [];
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
const fakePi = {
	registerTool: (tool: any) => registered.push(tool),
	registerToolRenderer: (resolver: any) => resolvers.push(resolver),
	registerCommand() {},
	registerShortcut() {},
	registerMarkdownTransformer() {},
	registerMessageRenderer() {},
	registerEntryRenderer() {},
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getThinkingLevel: () => "off",
	getAllTools: () => [],
	getSettings: () => ({}),
};
(await import("../extensions/index.ts")).default(fakePi as any);

const ctx = { ui: { requestRender() {}, notify() {} }, hasUI: false };
async function fire(event: string, payload: Record<string, unknown>) {
	let result: unknown;
	for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
	return result as any;
}

test("the built-in tools are drawn, not owned", () => {
	assert.equal(registered.length, 0, "registerTool must not claim the built-in names");
	assert.equal(resolvers.length, 1, "one renderer resolver");
	const resolver = resolvers[0];
	const next = () => "fallback";
	for (const name of TOOLS) {
		const renderers = resolver(name, next);
		assert.notEqual(renderers, "fallback", `${name} must be drawn by this package`);
		assert.equal(typeof renderers.renderCall, "function", `${name} renderCall`);
		assert.equal(typeof renderers.renderResult, "function", `${name} renderResult`);
	}
	// Tools it does not know stay someone else's business.
	assert.equal(resolver("mcp__server__tool", next), "fallback");
	assert.equal(resolver("bash_output", next), "fallback");
});

test("write reports the change against the file it replaced", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ccu-write-"));
	try {
		const existing = join(dir, "existing.txt");
		const fresh = join(dir, "fresh.txt");
		writeFileSync(existing, "old line\n");

		const changed = async (path: string, content: string) => {
			const toolCallId = `${path}-${content.length}`;
			await fire("tool_call", { type: "tool_call", toolName: "write", toolCallId, input: { path, content } });
			const result = await fire("tool_result", {
				type: "tool_result",
				toolName: "write",
				toolCallId,
				input: { path, content },
				details: undefined,
				isError: false,
			});
			return result?.details;
		};

		const diff = await changed(existing, "new line\n");
		assert.equal(diff?._type, "diff", "an overwrite shows a diff");
		assert.equal(diff.diff.added, 1);
		assert.equal(diff.diff.removed, 1);

		assert.equal((await changed(fresh, "hello\n"))?._type, "new", "a new file shows as created");
		assert.equal((await changed(existing, "old line\n"))?._type, "noChange", "identical content is a no-op");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("edit reports its diff details", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ccu-edit-"));
	try {
		const file = join(dir, "code.ts");
		writeFileSync(file, "const a = 1;\nconst b = 2;\n");
		const input = { path: file, edits: [{ oldText: "const b = 2;", newText: "const b = 3;" }] };
		await fire("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "edit-1", input });
		const result = await fire("tool_result", { type: "tool_result", toolName: "edit", toolCallId: "edit-1", input, details: {}, isError: false });
		assert.equal(result?.details?._type, "editInfo", "single edit details");
		assert.equal(result.details.added, 1);
		assert.equal(result.details.removed, 1);

		const multi = { path: file, edits: [
			{ oldText: "const a = 1;", newText: "const a = 10;" },
			{ oldText: "const b = 2;", newText: "const b = 20;" },
		] };
		await fire("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "edit-2", input: multi });
		const multiResult = await fire("tool_result", { type: "tool_result", toolName: "edit", toolCallId: "edit-2", input: multi, details: {}, isError: false });
		assert.equal(multiResult?.details?._type, "multiEditInfo", "multi edit details");
		assert.equal(multiResult.details.editCount, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash snapshots the files a command rewrites", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ccu-bash-"));
	try {
		const file = join(dir, "notes.txt");
		writeFileSync(file, "one\ntwo\n");
		const command = `sed -i 's/one/uno/' ${file}`;
		await fire("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "bash-1", input: { command } });
		writeFileSync(file, "uno\ntwo\n");
		const result = await fire("tool_result", {
			type: "tool_result",
			toolName: "bash",
			toolCallId: "bash-1",
			input: { command },
			details: { exitCode: 0 },
			isError: false,
		});
		assert.ok(Array.isArray(result?.details?.fileEdits), "file edits are attached");
		assert.equal(result.details.fileEdits.length, 1);
		assert.match(readFileSync(file, "utf8"), /uno/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failing tool call leaves the result alone", async () => {
	const input = { path: join(tmpdir(), "does-not-matter.txt"), content: "x" };
	await fire("tool_call", { type: "tool_call", toolName: "write", toolCallId: "write-err", input });
	const result = await fire("tool_result", {
		type: "tool_result",
		toolName: "write",
		toolCallId: "write-err",
		input,
		details: undefined,
		isError: true,
	});
	assert.equal(result, undefined, "no diff details for a failed write");
});

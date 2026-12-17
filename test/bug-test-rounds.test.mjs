import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanEnv, SCHEMA, startMcp } from "./support/intent-cloud.mjs";

const blocks = [
	{ type: "text", text: "До" },
	{ type: "image", base64: "YWJj", width: 300 },
	{ type: "text", text: "После" },
	{ type: "image", base64: "ZGVm", width: 700 },
];
const task = { task_id: "t" };
const submit = { ...task, submission_key: "k" };
const round = { ...submit, round_id: "r" };

async function setup(t, multiple = false) {
	const calls = [];
	async function cloud(alias) {
		const http = createServer(async (req, res) => {
			if (!req.url.includes("bug-test-rounds")) return res.writeHead(404).end();
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const body = raw ? JSON.parse(raw) : undefined;
			calls.push({
				alias,
				token: req.headers.authorization,
				method: req.method,
				url: req.url,
				body,
			});
			if (req.url.includes("imageId="))
				return res.writeHead(200, { "content-type": "image/png" }).end("abc");
			if (body?.version === 9)
				return res
					.writeHead(409)
					.end(JSON.stringify({ code: "CONFLICT", error: "Проверка изменилась" }));
			if (body?.version === 8)
				return res
					.writeHead(409)
					.end(JSON.stringify({ code: "CONFIRM", error: "Подтвердите смену" }));
			if (body?.taskId === "missing") return res.writeHead(404).end("{}");
			res.end(
				JSON.stringify({
					taskId: "t",
					rounds: [
						{
							id: "r",
							openedBy: { id: "other" },
							closedAt: null,
							cases: [{ id: "c", version: 2 }],
						},
					],
				}),
			);
		});
		await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
		t.after(() => http.close());
		return {
			alias,
			token: `token-${alias}`,
			journalId: `j-${alias}`,
			url: `http://127.0.0.1:${http.address().port}`,
		};
	}
	const targets = [await cloud("a")];
	if (multiple) targets.push(await cloud("b"));
	const dir = mkdtempSync(join(tmpdir(), "actari-rounds-"));
	const config = join(dir, "sync.json");
	writeFileSync(config, JSON.stringify({ targets }));
	const client = startMcp(
		t,
		cleanEnv({
			ACTARI_DB: join(dir, "journal.db"),
			ACTARI_SCHEMA: SCHEMA,
			ACTARI_SYNC_CONFIG: config,
			ACTARI_INTENT_POLL_MS: "3600000",
		}),
	);
	return { calls, client };
}

test("агент продолжает чужой раунд, передаёт версии и сохраняет порядок и ширину снимков", async (t) => {
	const { calls, client } = await setup(t);
	const names = (await client.call("tools/list")).result.tools.map((tool) => tool.name);
	assert.ok(names.includes("get_bug_test_rounds"), "нет get_bug_test_rounds");
	const history = await client.tool("get_bug_test_rounds", task);
	assert.equal(history.data.rounds[0].openedBy.id, "other");
	const next = await client.tool("continue_bug_test_round", { ...task, round_id: "r" });
	assert.deepEqual(next.data, history.data);
	assert.equal(
		(await client.tool("continue_bug_test_round", { ...task, round_id: "old" })).ok,
		false,
	);
	assert.equal(calls[0].url, "/api/mcp/read/bug-test-rounds?taskId=t");
	const base = { taskId: "t", submissionKey: "k" };
	const active = { ...base, roundId: "r" };
	for (const [tool, args, body] of [
		["transition_bug", { ...submit, action: "handoff" }, { ...base, action: "handoff" }],
		[
			"start_bug_test_round",
			{ ...submit, mode: "PLAN", build: "sha" },
			{ ...base, action: "start", mode: "PLAN", build: "sha" },
		],
		[
			"start_bug_test_round",
			{ ...round, mode: "QUICK" },
			{ ...active, action: "retry", mode: "QUICK" },
		],
		[
			"update_bug_test_round",
			{ ...round, version: 0, environment: "dev" },
			{ ...active, action: "metadata", version: 0, environment: "dev" },
		],
		[
			"update_bug_test_round",
			{ ...round, version: 1, mode: "PLAN", confirm: true },
			{ ...active, action: "mode", version: 1, mode: "PLAN", confirm: true },
		],
		[
			"mark_bug_test_case",
			{ ...round, case_id: "c", case_version: 2, status: "FAILED", blocks },
			{ ...active, action: "mark", caseId: "c", caseVersion: 2, status: "FAILED", blocks },
		],
		[
			"comment_bug_test_round",
			{ ...round, case_id: "c", blocks },
			{ ...active, action: "comment", caseId: "c", blocks },
		],
		["comment_bug_test_round", { ...round, blocks }, { ...active, action: "comment", blocks }],
		[
			"finish_bug_test_round",
			{ ...round, version: 7 },
			{ ...active, action: "finish", version: 7 },
		],
	]) {
		const result = await client.tool(tool, args);
		assert.ok(result.ok, result.text);
		assert.deepEqual(calls.at(-1), {
			alias: "a",
			token: "Bearer token-a",
			method: "POST",
			url: "/api/mcp/bug-test-rounds",
			body,
		});
	}
	const image = await client.call("tools/call", {
		name: "get_bug_test_round_image",
		arguments: { ...task, image_id: "x" },
	});
	assert.deepEqual(image.result.content[0], { type: "image", mimeType: "image/png", data: "YWJj" });
	assert.equal(calls.at(-1).url, "/api/mcp/read/bug-test-rounds?taskId=t&imageId=x");
});

test("не передаёт снимки в соседнее облако, отклоняет чужие файлы, подмену автора и выбор адреса", async (t) => {
	const { calls, client } = await setup(t, true);
	for (const extra of [
		{},
		{ target: "http://example.test" },
		{ target: "b", author_id: "other" },
		{ target: "b", blocks: [{ type: "image", base64: "YWJj", path: "file" }] },
		{ target: "b", blocks: [{ type: "image", imageId: "x" }] },
		{ target: "b", blocks: [{ type: "image", base64: "YWJj", width: 0 }] },
	]) {
		const result = await client.tool("comment_bug_test_round", { ...round, blocks, ...extra });
		assert.equal(result.ok, false);
	}
	assert.equal(calls.length, 0);
	const missing = await client.tool("comment_bug_test_round", {
		...round,
		target: "b",
		task_id: "missing",
		blocks,
	});
	assert.equal(missing.ok, false);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].token, "Bearer token-b");
	assert.equal(calls[0].alias, "b");
});

test("код конфликта и подтверждение различимы, повтор сохраняет ключ", async (t) => {
	const { calls, client } = await setup(t);
	for (const version of [8, 9, 9]) {
		const result = await client.tool("update_bug_test_round", { ...round, mode: "QUICK", version });
		assert.equal(result.ok, false);
		assert.match(result.text, version === 8 ? /CONFIRM/ : /CONFLICT/);
	}
	assert.deepEqual(calls[1].body, calls[2].body);
	assert.equal(calls[2].body.submissionKey, "k");
});

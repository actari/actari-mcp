import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mcpEnv, startMcp, TOKEN } from "./support/intent-cloud.mjs";

async function setup(t, status = 200) {
	const calls = [];
	const cloud = createServer(async (req, res) => {
		if (!req.url.includes("check-results")) {
			res.writeHead(404).end();
			return;
		}
		let body = "";
		for await (const chunk of req) body += chunk;
		calls.push({
			method: req.method,
			url: req.url,
			token: req.headers.authorization,
			body: body && JSON.parse(body),
		});
		res.writeHead(status, { "content-type": "application/json" });
		const row = { id: "id", url: "https://example.test/app/team/bugs/t?checkResult=id" };
		res.end(
			JSON.stringify(
				status === 403
					? { error: "read-only token" }
					: req.url.includes("taskId=")
						? { results: [row] }
						: row,
			),
		);
	});
	await new Promise((resolve) => cloud.listen(0, "127.0.0.1", resolve));
	t.after(() => cloud.close());
	const dir = mkdtempSync(join(tmpdir(), "actari-check-results-"));
	const client = startMcp(t, mcpEnv(dir, `http://127.0.0.1:${cloud.address().port}`));
	return { calls, client };
}

const blocks = [
	{ type: "text", text: "До" },
	{ type: "image", base64: "YWJj" },
	{ type: "text", text: "После" },
	{ type: "image", base64: "ZGVm" },
];
const args = {
	task_id: "t",
	submission_key: "key",
	title: "Проверка",
	outcome: "FAILED",
	blocks,
	test_plan_item_id: "case",
};

test("один вызов с двумя снимками, история и ссылка на исходную запись", async (t) => {
	const { calls, client } = await setup(t);
	const saved = await client.tool("record_check_result", args);
	assert.ok(saved.ok, saved.text);
	assert.equal(saved.data.id, "id");
	assert.match(saved.data.url, /checkResult=id/);
	assert.deepEqual(calls, [
		{
			method: "POST",
			url: "/api/mcp/check-results",
			token: `Bearer ${TOKEN}`,
			body: {
				target: { taskId: "t" },
				input: {
					submissionKey: "key",
					title: args.title,
					outcome: "FAILED",
					blocks,
					testPlanItemId: "case",
				},
			},
		},
	]);
	const list = await client.tool("list_check_results", { task_id: "t" });
	assert.deepEqual(list.data, { results: [saved.data] });
	const get = await client.tool("get_check_result", { result_id: "id" });
	assert.deepEqual(get.data, saved.data);
	assert.deepEqual(
		calls.slice(1).map((c) => [c.method, c.url]),
		[
			["GET", "/api/mcp/read/check-results?taskId=t"],
			["GET", "/api/mcp/read/check-results?resultId=id"],
		],
	);
});

test("не передаёт путь к файлу, неоднозначную цель и данные в неизвестное облако", async (t) => {
	const { calls, client } = await setup(t);
	for (const invalid of [
		{ blocks: [blocks[0], { type: "image", path: "/tmp/test" }] },
		{ feature_id: "f" },
		{ target: "bad" },
	]) {
		const result = await client.tool("record_check_result", { ...args, ...invalid });
		assert.equal(result.ok, false);
	}
	assert.equal(calls.length, 0);
});

test("READ получает отказ, повтор отправляет прежний ключ", async (t) => {
	const { calls, client } = await setup(t, 403);
	for (let i = 0; i < 2; ++i) {
		const result = await client.tool("record_check_result", {
			...args,
			task_id: undefined,
			feature_id: "f",
			blocks: [blocks[0]],
		});
		assert.equal(result.ok, false);
		assert.match(result.text, /прав/);
	}
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].body, calls[1].body);
	assert.equal(calls[0].body.target.featureId, "f");
	assert.equal(calls[0].body.input.submissionKey, "key");
});

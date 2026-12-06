// handoff_feature (спека 2026-11-23 mcp-handoff-feature §3): агент сдаёт фичу тем же
// переходом, что кнопка «Сдать фичу». Адресация — project+slug или feature.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WS, mcpEnv, startIntentCloud, startMcp } from "./support/intent-cloud.mjs";
import { AGENT_PHRASES } from "../agent-phrases.mjs";

const tmpDir = () => mkdtempSync(join(tmpdir(), "actari-feature-handoff-"));

const FEATURE = { id: "f-1", title: "Прогноз", url: "https://cloud.test/features/f-1" };

async function setup(t, { cloudOptions = {}, bind = true } = {}) {
	const cloud = await startIntentCloud(t, cloudOptions);
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		...(bind ? { cloud_workspace_id: WS.id } : {}),
	});
	return { cloud, c };
}

test("tools/list: handoff_feature на русском, project обязателен, строка в инструкциях", async (t) => {
	const { c } = await setup(t);
	const tools = (await c.call("tools/list", {})).result.tools;
	const tool = tools.find((x) => x.name === "handoff_feature");
	assert.ok(tool, "handoff_feature в tools/list");
	assert.match(tool.description, /[а-яё]{4,}/i);
	assert.deepEqual(tool.inputSchema.required, ["project"]);
	const init = await c.call("initialize", {
		protocolVersion: "2024-11-05",
		capabilities: {},
		clientInfo: { name: "t", version: "0" },
	});
	assert.match(init.result.instructions, /handoff_feature/);
	assert.match(init.result.instructions, /record_release/);
	assert.match(init.result.instructions, /Подключи actari: адрес/);
	assert.match(init.result.instructions, /First run phrase/);
	assert.match(init.result.instructions, /ОДИН вопрос/);
	for (const p of AGENT_PHRASES) {
		assert.ok(init.result.instructions.includes(p.ru), `initialize несёт фразу ${p.id}`);
	}
	assert.match(init.result.instructions, /Что сделано в проекте\?/);
	assert.match(init.result.instructions, /list_tasks \{ project, status: "ACCEPTED" \}/);
});

test("slug: тело с workspaceId, project, slug, note; текст «Фича сдана»", async (t) => {
	const { c, cloud } = await setup(t);
	const res = await c.tool("handoff_feature", { project: "demo", slug: "brief-one", note: "ок" });
	assert.equal(res.ok, true, res.text);
	assert.deepEqual(cloud.state.handoffs, [
		{ workspaceId: WS.id, project: "demo", slug: "brief-one", note: "ок" },
	]);
	assert.match(res.text, /Фича сдана: Прогноз \(https:\/\/cloud\.test\/features\/f-1\)/);
	assert.match(res.text, /DONE/);
	assert.match(res.text, /record_release/);
});

test("feature: тело с workspaceId и feature, без project и slug", async (t) => {
	const { c, cloud } = await setup(t);
	const res = await c.tool("handoff_feature", { project: "demo", feature: "ACT-12" });
	assert.equal(res.ok, true, res.text);
	assert.deepEqual(cloud.state.handoffs, [{ workspaceId: WS.id, feature: "ACT-12" }]);
});

test("done с предупреждениями: строка предупреждений в ответе", async (t) => {
	const { c } = await setup(t, {
		cloudOptions: {
			handoffBody: {
				outcome: "done",
				status: "DONE",
				feature: FEATURE,
				warnings: "Открыт вопрос AI-продакта",
			},
		},
	});
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, true, res.text);
	assert.match(res.text, /Предупреждения: Открыт вопрос AI-продакта/);
});

test("already_done: не ошибка, «ничего не записано»", async (t) => {
	const { c } = await setup(t, {
		cloudOptions: {
			handoffBody: { outcome: "already_done", status: "DONE", feature: FEATURE },
		},
	});
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, true, res.text);
	assert.match(res.text, /Фича уже сдана: Прогноз — ничего не записано/);
});

test("blocked: ошибка с причиной, невыполненными условиями и названием задачи", async (t) => {
	const { c } = await setup(t, {
		cloudOptions: {
			handoffStatus: 409,
			handoffBody: {
				outcome: "blocked",
				reason: "tasks_open",
				message: "Есть незакрытые задачи: 1",
				handoffChecks: [
					{ id: "tasks_done", label: "Все задачи закрыты", ok: false },
					{ id: "test_round", label: "Тестовый раунд пройден", ok: true },
				],
				blockingTasks: [{ id: "t-9", title: "Доделать экспорт" }],
				feature: FEATURE,
			},
		},
	});
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, false);
	assert.match(res.text, /Есть незакрытые задачи: 1/);
	assert.match(res.text, /Все задачи закрыты/);
	assert.doesNotMatch(res.text, /Тестовый раунд пройден/);
	assert.match(res.text, /Доделать экспорт/);
});

test("not_found: ошибка с причиной облака", async (t) => {
	const { c } = await setup(t, {
		cloudOptions: {
			handoffStatus: 404,
			handoffBody: {
				outcome: "not_found",
				error: "Feature not found",
				reason: "Фича demo/s не найдена",
			},
		},
	});
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, false);
	assert.match(res.text, /Фича demo\/s не найдена/);
});

test("forbidden: отказ по правам с причиной", async (t) => {
	const { c } = await setup(t, {
		cloudOptions: {
			handoffStatus: 403,
			handoffBody: { outcome: "forbidden", error: "Forbidden", reason: "Нет права менять фичи" },
		},
	});
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, false);
	assert.match(res.text, /Нет права менять фичи/);
});

test("обе адресации или ни одной: ошибка до запроса", async (t) => {
	const { c, cloud } = await setup(t);
	const both = await c.tool("handoff_feature", { project: "demo", slug: "s", feature: "ACT-1" });
	assert.equal(both.ok, false);
	assert.match(both.text, /slug|feature/);
	const none = await c.tool("handoff_feature", { project: "demo" });
	assert.equal(none.ok, false);
	assert.equal(cloud.state.handoffs.length, 0);
});

test("проект без облака: отказ как у answer_question", async (t) => {
	const { c, cloud } = await setup(t, { bind: false });
	const res = await c.tool("handoff_feature", { project: "demo", slug: "s" });
	assert.equal(res.ok, false);
	assert.match(res.text, /не привязан к облаку/);
	assert.equal(cloud.state.handoffs.length, 0);
});

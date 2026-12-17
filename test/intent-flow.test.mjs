// Петля намерений на процессе сервера (спека 2026-09-14 §9): вмешательство
// человека в облаке действует на первом же действии агента.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	changeFeedKey,
	INTENT_CACHE_DDL,
	readIntentMeta,
	writeIntentMeta,
	writeIntentView,
} from "../intent.mjs";

import {
	LEAD,
	ME,
	OTHER_WS,
	SCHEMA,
	TOKEN,
	WS,
	cleanEnv,
	mcpEnv,
	startIntentCloud,
	startMcp,
	today,
	waitFor,
} from "./support/intent-cloud.mjs";

const tmpDir = () => mkdtempSync(join(tmpdir(), "actari-intent-flow-"));

async function setupTaken(
	t,
	{ cloudOptions = {}, project = { name: "demo", cloud_workspace_id: WS.id }, envExtra = {} } = {},
) {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }], ...cloudOptions });
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl, envExtra));
	await c.tool("register_project", {
		name: project.name,
		root_path: `/tmp/${project.name}`,
		...(project.cloud_workspace_id ? { cloud_workspace_id: project.cloud_workspace_id } : {}),
	});
	const taken = await c.tool("take", { task_id: "intent-1" });
	assert.equal(taken.ok, true, taken.text);
	return { cloud, c, taskId: `${project.name}/${today()}-work` };
}

async function draft(c, project = "demo", extra = {}) {
	return c.tool("draft_task", {
		project,
		slug: "work",
		title: "Работа",
		task_text: "текст",
		intent_task_id: "intent-1",
		...extra,
	});
}

async function eventTypes(c, taskId) {
	const r = await c.tool("get_task", { task_id: taskId });
	return r.data.events.map((event) => event.type);
}

test("отмена человеком: следующий акт отклонён текстом, событие не пишется, mark_failed проходит", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	assert.equal((await draft(c)).ok, true);
	assert.equal((await c.tool("delegate", { task_id: taskId, executor: "grok" })).ok, true);

	cloud.cancel("intent-1", "фича снята");
	const report = await c.tool("submit_report", { task_id: taskId, report: "готово" });
	assert.equal(report.ok, false);
	assert.match(
		report.text,
		/^Ошибка: намерение «Намерение intent-1» \(intent-1\) отменено в облаке — Лид, .+ UTC: «фича снята»/,
	);
	assert.match(report.text, /mark_failed/);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted", "Delegated"]);

	const failed = await c.tool("mark_failed", {
		task_id: taskId,
		reason: "отменено человеком: фича снята",
	});
	assert.equal(failed.ok, true);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted", "Delegated", "Failed"]);
});

test("ручное закрытие человеком отклоняет accept", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	await c.tool("delegate", { task_id: taskId, executor: "grok" });
	await c.tool("submit_report", { task_id: taskId, report: "готово" });
	cloud.closeManually("intent-1", "сделали руками");
	const accepted = await c.tool("accept", { task_id: taskId, evidence: "abc123" });
	assert.equal(accepted.ok, false);
	assert.match(accepted.text, /закрыто человеком вручную — Лид/);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted", "Delegated", "ReportSubmitted"]);
});

test("возврат в инбокс и передача другому: «больше не твоё»", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.returnToInbox("intent-1", "переделать");
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, false);
	assert.match(delegated.text, /больше не твоё: возвращено в инбокс — Лид, .+: «переделать»/);

	const second = await setupTaken(t);
	await draft(second.c);
	second.cloud.giveTo("intent-1", { id: "u-ira", name: "Ира" });
	const rework = await second.c.tool("delegate", { task_id: second.taskId, executor: "grok" });
	assert.match(rework.text, /больше не твоё: его взял Ира/);
});

test("новые критерии: delegate с уведомлением, accept отклонён до intent_status", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.changeCriteria("intent-1", "- отдаёт 7 дней\n- кэш 10 минут");
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, true);
	assert.equal(
		delegated.data?.status,
		"DELEGATED",
		"JSON результата цел: уведомления — отдельным блоком",
	);
	assert.equal(delegated.parts.length, 2);
	assert.match(
		delegated.text,
		/\n\nИзменения по твоим намерениям:\n- критерии приёмки «Намерение intent-1» \(intent-1\) изменились \(версия 1 → 2\):\n {2}\+ - кэш 10 минут/,
	);

	await c.tool("submit_report", { task_id: taskId, report: "готово" });
	const blocked = await c.tool("accept", { task_id: taskId, evidence: "abc123" });
	assert.equal(blocked.ok, false);
	assert.match(blocked.text, /intent_status \{ task_id: "intent-1" \}/);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted", "Delegated", "ReportSubmitted"]);
});

test("draft_task: без take — отказ; проект другого пространства — отказ; без привязки при двух пространствах — отказ", async (t) => {
	const cloud = await startIntentCloud(t, {
		intents: [{ id: "intent-1" }],
		workspaces: [WS, OTHER_WS],
	});
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	await c.tool("register_project", {
		name: "elsewhere",
		root_path: "/tmp/elsewhere",
		cloud_workspace_id: OTHER_WS.id,
	});
	await c.tool("register_project", { name: "loose", root_path: "/tmp/loose" });

	const notTaken = await draft(c);
	assert.equal(notTaken.ok, false);
	assert.match(notTaken.text, /не взято тобой — сначала take \{ task_id: "intent-1" \}/);

	await c.tool("take", { task_id: "intent-1" });
	const wrongSpace = await draft(c, "elsewhere");
	assert.equal(wrongSpace.ok, false);
	assert.match(
		wrongSpace.text,
		/проект «elsewhere» привязан к другому пространству \(ws-other\), а намерение intent-1 — из пространства alpha-space/,
	);
	assert.match(
		wrongSpace.text,
		/sync_scope \{ workspace: "alpha-space", projects: \["elsewhere"\] \}/,
	);

	const unbound = await draft(c, "loose");
	assert.equal(unbound.ok, false);
	assert.match(
		unbound.text,
		/проект «loose» не привязан к пространству, а пространств у токена несколько/,
	);

	const ok = await draft(c, "demo");
	assert.equal(ok.ok, true, ok.text);
});

test("draft_task: без привязки при одном пространстве — проходит с уведомлением", async (t) => {
	const { c } = await setupTaken(t, { project: { name: "loose" } });
	const drafted = await draft(c, "loose");
	assert.equal(drafted.ok, true, drafted.text);
	assert.match(
		drafted.text,
		/проект «loose» не привязан к пространству — пока пространство одно, журнал уедет в alpha-space/,
	);
});

test("облако недоступно: решение по кэшу с предупреждением, работа не встаёт", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.state.down = true;
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, true, delegated.text);
	assert.match(
		delegated.text,
		/состояние намерения intent-1 не проверено: облако недоступно \(HTTP 503\) — решение по кэшу на/,
	);
});

test("старое облако без маршрута намерений: проверки выключаются, работа идёт", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t, { cloudOptions: { intentsRoute: false } });
	const drafted = await draft(c);
	assert.equal(drafted.ok, true, drafted.text);
	assert.match(drafted.text, /облако не поддерживает состояние намерений/);
	cloud.cancel("intent-1");
	assert.equal(
		(await c.tool("delegate", { task_id: taskId, executor: "grok" })).ok,
		true,
		"проверок нет",
	);
});

test("get_task показывает сводку намерения; задача без намерения — без сводки", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.cancel("intent-1");
	const card = await c.tool("get_task", { task_id: taskId });
	assert.equal(card.ok, true);
	assert.deepEqual(card.data.intent, {
		intent_task_id: "intent-1",
		state: "cancelled",
		override: "CANCELLED",
		is_mine: true,
		criteria_version: 1,
		source: "cloud",
	});

	await c.tool("draft_task", {
		project: "demo",
		slug: "plain",
		title: "Без намерения",
		task_text: "т",
	});
	const plain = await c.tool("get_task", { task_id: `demo/${today()}-plain` });
	assert.equal("intent" in plain.data, false);
});

test("inbox: моя/свободная, приоритет, критерии, проект журнала; несколько целей — без дублей", async (t) => {
	const a = await startIntentCloud(t, {
		intents: [
			{ id: "free-urgent", priority: "URGENT", acceptanceCriteria: "- a\n- b" },
			{ id: "mine", assignee: ME },
		],
	});
	const b = await startIntentCloud(t, {
		intents: [
			{ id: "mine", assignee: ME },
			{ id: "only-b", acceptanceCriteria: null },
		],
	});
	const dir = tmpDir();
	const configPath = join(dir, "sync.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			targets: [
				{ alias: "a", url: a.baseUrl, token: TOKEN, journalId: "j-a" },
				{ alias: "b", url: b.baseUrl, token: TOKEN, journalId: "j-b" },
			],
		}),
	);
	const c = startMcp(
		t,
		cleanEnv({
			ACTARI_DB: join(dir, "journal.db"),
			ACTARI_SCHEMA: SCHEMA,
			ACTARI_SYNC_CONFIG: configPath,
			ACTARI_INTENT_POLL_MS: "3600000",
		}),
	);
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});

	const inbox = await c.tool("inbox");
	assert.match(inbox.text, /^3 намерений:/);
	assert.ok(
		inbox.text.includes(
			"- free-urgent [срочно] Намерение free-urgent — свободная · 2 критерия\n  фича: Прогноз · пространство: alpha-space · проект журнала: demo",
		),
		inbox.text,
	);
	assert.ok(inbox.text.includes("- mine Намерение mine — моя · 1 критерий"), inbox.text);
	assert.ok(
		inbox.text.includes("- only-b Намерение only-b — свободная · без критериев"),
		inbox.text,
	);
	assert.equal(inbox.text.split("- mine ").length - 1, 1, "дубль из второй цели не показан");
});

test("take: отказы облака текстом; успешный take отдаёт критерии и проект и запоминает увиденное", async (t) => {
	const cloud = await startIntentCloud(t, {
		intents: [
			{
				id: "other",
				intentState: "TAKEN",
				takenBy: { id: "u-ira", name: "Ира" },
				assignee: { id: "u-ira", name: "Ира" },
				isMine: false,
			},
			{
				id: "cancelled",
				override: { kind: "CANCELLED", note: "снята", by: LEAD, at: "2026-09-14T09:00:00.000Z" },
			},
			{ id: "intent-1", priority: "HIGH", assignee: ME },
		],
	});
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});

	assert.match(
		(await c.tool("take", { task_id: "other" })).text,
		/^не взято: намерение «Намерение other» уже взял Ира \(/,
	);
	assert.match(
		(await c.tool("take", { task_id: "cancelled" })).text,
		/^не взято: намерение «Намерение cancelled» отменено — Лид, 2026-09-14 09:00 UTC: «снята»/,
	);

	const taken = await c.tool("take", { task_id: "intent-1" });
	for (const expected of [
		/Приоритет: высокий/,
		/Исполнитель: Алексей/,
		/Проект журнала: demo \(привязан к пространству alpha-space\)/,
		/## Критерии приёмки \(версия 1\)\n- отдаёт 7 дней/,
		/draft_task с intent_task_id: "intent-1" \(project: "demo", /,
	]) {
		assert.match(taken.text, expected);
	}

	// Критерии поменяли до draft: take запомнил версию 1, draft получает разницу
	cloud.changeCriteria("intent-1", "- новое");
	const drafted = await draft(c);
	assert.equal(drafted.ok, true, drafted.text);
	assert.match(drafted.text, /изменились \(версия 1 → 2\)/);
});

test("intent_status: состояние и разница критериев; после просмотра accept проходит", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	await c.tool("delegate", { task_id: taskId, executor: "grok" });
	await c.tool("submit_report", { task_id: taskId, report: "готово" });
	cloud.changeCriteria("intent-1", "- отдаёт 7 дней\n- кэш 10 минут");
	assert.equal((await c.tool("accept", { task_id: taskId, evidence: "abc123" })).ok, false);

	const status = await c.tool("intent_status", { task_id: taskId });
	assert.equal(status.ok, true);
	for (const expected of [
		/^Намерение «Намерение intent-1» \(intent-1\)/,
		/Состояние: взято/,
		/Критерии приёмки \(версия 2\):\n- отдаёт 7 дней\n- кэш 10 минут/,
		/Изменения с прошлого просмотра \(версия 1 → 2\):\n {2}\+ - кэш 10 минут/,
		/Последнее вмешательство: критерии изменены — Лид/,
	]) {
		assert.match(status.text, expected);
	}

	const accepted = await c.tool("accept", { task_id: taskId, evidence: "abc123" });
	assert.equal(accepted.ok, true, accepted.text);

	const byCloudId = await c.tool("intent_status", { task_id: "intent-1" });
	assert.doesNotMatch(byCloudId.text, /Изменения с прошлого просмотра/, "всё уже увидено");
	const unlinked = await c.tool("intent_status", { task_id: "demo/2026-01-01-nothing" });
	assert.equal(unlinked.ok, false);
	assert.match(unlinked.text, /не связана с намерением/);
});

test("release_intent: живая попытка — отказ; после mark_failed отпущено; черновик не мешает", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	await c.tool("delegate", { task_id: taskId, executor: "grok" });

	const blocked = await c.tool("release_intent", { task_id: "intent-1", note: "не успеваю" });
	assert.equal(blocked.ok, false);
	assert.match(
		blocked.text,
		new RegExp(`есть живые попытки в журнале — ${taskId.replace("/", "\\/")} \\(DELEGATED\\)`),
	);
	assert.deepEqual(cloud.state.releases, []);

	await c.tool("mark_failed", { task_id: taskId, reason: "не успеваю" });
	const released = await c.tool("release_intent", { task_id: "intent-1", note: "не успеваю" });
	assert.equal(released.ok, true, released.text);
	assert.match(released.text, /^намерение «Намерение intent-1» отпущено в инбокс/);
	assert.deepEqual(cloud.state.releases, [{ id: "intent-1", note: "не успеваю" }]);
	assert.equal(cloud.state.views.get("intent-1").intentState, "PROPOSED");

	// Черновик по намерению: закрыть событием нельзя, отпускать не мешает
	const second = await setupTaken(t);
	await draft(second.c);
	const withDraft = await second.c.tool("release_intent", { task_id: "intent-1" });
	assert.equal(withDraft.ok, true, withDraft.text);
	assert.match(
		withDraft.text,
		new RegExp(`черновик ${second.taskId.replace("/", "\\/")} остаётся в журнале`),
	);

	const notMine = await second.c.tool("release_intent", { task_id: "intent-1" });
	assert.match(notMine.text, /^не отпущено: намерение intent-1 взято не тобой/);
});

test("мок: release ставит reopenedAt, часы не опережают реальные", async (t) => {
	const before = Date.now();
	const { cloud, c } = await setupTaken(t);
	await draft(c);
	const released = await c.tool("release_intent", { task_id: "intent-1" });
	assert.equal(released.ok, true, released.text);
	const view = cloud.state.views.get("intent-1");
	assert.ok(view.reopenedAt, "release ставит reopenedAt, как core после RELEASE");
	const after = Date.now();
	const reopenedMs = Date.parse(view.reopenedAt);
	assert.ok(reopenedMs >= before, `reopenedAt ${view.reopenedAt} раньше старта теста`);
	assert.ok(
		reopenedMs - after < 100,
		`reopenedAt ${view.reopenedAt} опережает реальные часы (после=${new Date(after).toISOString()})`,
	);
	assert.ok(
		cloud.state.clock.getTime() - after < 100,
		`часы мока ${cloud.state.clock.toISOString()} опережают реальные`,
	);
});

test("фоновый опрос: изменение приходит в ответ следующего инструмента один раз; без намерений опроса нет", async (t) => {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }] });
	const idle = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl, { ACTARI_INTENT_POLL_MS: "100" }));
	await idle.tool("list_tasks");
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.deepEqual(cloud.state.changesQueries, [], "кэш пуст — опрашивать нечего");

	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl, { ACTARI_INTENT_POLL_MS: "100" }));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	await c.tool("take", { task_id: "intent-1" });
	cloud.cancel("intent-1", "фича снята");

	let text = "";
	const arrived = await waitFor(async () => {
		text = (await c.tool("list_tasks")).text;
		return text.includes("Изменения по твоим намерениям:");
	});
	assert.ok(arrived, text);
	assert.match(text, /- «Намерение intent-1» \(intent-1\): отменено — Лид, .+ UTC: «фича снята»/);

	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.doesNotMatch(
		(await c.tool("list_tasks")).text,
		/Изменения по твоим намерениям/,
		"показано один раз",
	);
});

test("предупреждение синка о ненайденном намерении доходит до агента", async (t) => {
	const { c } = await setupTaken(t, { cloudOptions: { missingIntentIds: ["intent-1"] } });
	const drafted = await draft(c);
	assert.equal(drafted.ok, true, drafted.text);
	let text = drafted.text;
	const arrived =
		text.includes("синк: задача") ||
		(await waitFor(async () => {
			text = (await c.tool("list_tasks")).text;
			return text.includes("синк: задача");
		}));
	assert.ok(arrived, text);
	assert.match(
		text,
		new RegExp(
			`синк: задача demo/${today()}-work ссылается на намерение intent-1, которого нет в пространстве alpha-space`,
		),
	);
});

test("release → retake → тот же slug: старый черновик — история, другой slug проходит", async (t) => {
	const { c, taskId } = await setupTaken(t);
	assert.equal((await draft(c)).ok, true);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted"]);

	assert.equal((await c.tool("release_intent", { task_id: "intent-1" })).ok, true);
	assert.equal((await c.tool("take", { task_id: "intent-1" })).ok, true);

	const same = await draft(c);
	assert.equal(same.ok, false);
	assert.match(
		same.text,
		new RegExp(`черновик ${taskId.replace("/", "\\/")} заведён до возврата намерения в инбокс`),
	);
	assert.match(same.text, /draft_task с другим slug и intent_task_id: "intent-1"/);
	assert.deepEqual(await eventTypes(c, taskId), ["TaskDrafted"]);

	const other = await c.tool("draft_task", {
		project: "demo",
		slug: "work-2",
		title: "Работа",
		task_text: "текст",
		intent_task_id: "intent-1",
	});
	assert.equal(other.ok, true, other.text);
	const delegated = await c.tool("delegate", {
		task_id: `demo/${today()}-work-2`,
		executor: "grok",
	});
	assert.equal(delegated.ok, true, delegated.text);
});

test("человек вернул в инбокс, черновик DRAFT: не делегируй, без mark_failed", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.returnToInbox("intent-1", "переделать");
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, false);
	assert.match(delegated.text, /Не делегируй/);
	assert.doesNotMatch(delegated.text, /mark_failed/);
});

test("отмена при DRAFT: текст без mark_failed", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	cloud.cancel("intent-1", "фича снята");
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, false);
	assert.match(delegated.text, /отменено в облаке/);
	assert.match(delegated.text, /Не делегируй/);
	assert.doesNotMatch(delegated.text, /mark_failed/);
});

test("попытка DELEGATED, человек вернул в инбокс: подсказка mark_failed осталась", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	await draft(c);
	assert.equal((await c.tool("delegate", { task_id: taskId, executor: "grok" })).ok, true);
	cloud.returnToInbox("intent-1", "переделать");
	const report = await c.tool("submit_report", { task_id: taskId, report: "готово" });
	assert.equal(report.ok, false);
	assert.match(report.text, /mark_failed/);
	assert.doesNotMatch(report.text, /Не делегируй/);
});

test("задача без take: submit_report говорит сначала take, после take проходит", async (t) => {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }] });
	const dir = tmpDir();
	const c = startMcp(t, mcpEnv(dir, cloud.baseUrl));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	const taskId = `demo/${today()}-legacy`;
	const journal = new DatabaseSync(join(dir, "journal.db"));
	journal.prepare("INSERT INTO events(task_id, type, payload) VALUES (?, ?, ?)").run(
		taskId,
		"TaskDrafted",
		JSON.stringify({
			project: "demo",
			title: "Старая",
			task_text: "т",
			intent_task_id: "intent-1",
		}),
	);
	journal
		.prepare("INSERT INTO events(task_id, type, payload) VALUES (?, ?, ?)")
		.run(taskId, "Delegated", JSON.stringify({ executor: "grok" }));
	journal.close();

	assert.equal(cloud.state.views.get("intent-1").intentState, "PROPOSED");
	assert.equal(cloud.state.views.get("intent-1").isMine, false);

	const report = await c.tool("submit_report", { task_id: taskId, report: "готово" });
	assert.equal(report.ok, false);
	assert.match(report.text, /сначала take \{ task_id: "intent-1" \}/);
	assert.doesNotMatch(report.text, /mark_failed/);

	assert.equal((await c.tool("take", { task_id: "intent-1" })).ok, true);
	const again = await c.tool("submit_report", { task_id: taskId, report: "готово" });
	assert.equal(again.ok, true, again.text);
});

test("зависший курсор синка: draft_task непривязанного проекта укладывается в таймаут", async (t) => {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }], hang: ["cursor"] });
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl, { ACTARI_INTENT_TIMEOUT_MS: "300" }));
	await c.tool("register_project", { name: "loose", root_path: "/tmp/loose" });
	assert.equal((await c.tool("take", { task_id: "intent-1" })).ok, true);
	const started = Date.now();
	const drafted = await draft(c, "loose");
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 3000, `draft_task занял ${elapsed} мс`);
	assert.equal(drafted.ok, true, drafted.text);
	assert.match(drafted.text, /число пространств проверить не удалось/);
});

test("зависший инбокс: inbox укладывается в таймаут", async (t) => {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }], hang: ["inbox"] });
	const c = startMcp(t, mcpEnv(tmpDir(), cloud.baseUrl, { ACTARI_INBOX_TIMEOUT_MS: "300" }));
	const started = Date.now();
	const inbox = await c.tool("inbox");
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 3000, `inbox занял ${elapsed} мс`);
	assert.match(inbox.text, /ошибка инбокса/);
});

test("опрос изменений дочитывает ленту постранично при лимите облака", async (t) => {
	const cloud = await startIntentCloud(t, {
		intents: [{ id: "one" }, { id: "two" }, { id: "three" }],
		changesLimit: 2,
	});
	const c = startMcp(
		t,
		mcpEnv(tmpDir(), cloud.baseUrl, {
			ACTARI_INTENT_POLL_MS: "100",
			ACTARI_CHANGES_PAGE: "2",
		}),
	);
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	for (const id of ["one", "two", "three"]) {
		assert.equal((await c.tool("take", { task_id: id })).ok, true);
	}
	cloud.cancel("one", "снята");
	cloud.changeCriteria("two", "- новое");
	cloud.setPriority("three", "HIGH");

	const seen = new Set();
	let text = "";
	const arrived = await waitFor(async () => {
		text = (await c.tool("list_tasks")).text;
		for (const id of ["one", "two", "three"]) {
			if (text.includes(`(${id})`)) seen.add(id);
		}
		return seen.size === 3;
	});
	assert.ok(arrived, `seen=${[...seen].join(",") || "∅"} text=${text}`);
});

test("кэш потерян: delegate с уведомлением о критериях, accept до intent_status отказ", async (t) => {
	const cloud = await startIntentCloud(t, { intents: [{ id: "intent-1" }] });
	const dir = tmpDir();
	const c = startMcp(t, mcpEnv(dir, cloud.baseUrl));
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	assert.equal((await c.tool("take", { task_id: "intent-1" })).ok, true);
	assert.equal((await draft(c)).ok, true);
	const taskId = `demo/${today()}-work`;
	const journal = new DatabaseSync(join(dir, "journal.db"));
	journal.exec("DELETE FROM intent_cache");
	journal.close();

	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, true, delegated.text);
	assert.match(delegated.text, /критерии приёмки/);
	assert.equal((await c.tool("submit_report", { task_id: taskId, report: "готово" })).ok, true);
	const blocked = await c.tool("accept", { task_id: taskId, evidence: "abc123" });
	assert.equal(blocked.ok, false);
	assert.match(blocked.text, /intent_status \{ task_id: "intent-1" \}/);
	assert.equal((await c.tool("intent_status", { task_id: taskId })).ok, true);
	assert.equal((await c.tool("accept", { task_id: taskId, evidence: "abc123" })).ok, true);
});

test("release_intent: отказы облака по причине 409 и 403", async (t) => {
	const { cloud, c } = await setupTaken(t);
	await draft(c);
	const cases = [
		[{ status: 409, reason: "overridden" }, /закрыто человеком/],
		[{ status: 409, reason: "already_in_state" }, /уже в инбоксе/],
		[{ status: 409, reason: "conflict" }, /одновременное изменение/],
		[{ status: 409, reason: "taken_by_other" }, /взято не тобой/],
		[{ status: 409, reason: "note_required" }, /не отпущено: note_required/],
		[{ status: 403 }, /не участник/],
	];
	for (const [over, pattern] of cases) {
		cloud.state.releaseOverride = over;
		const released = await c.tool("release_intent", { task_id: "intent-1" });
		assert.match(released.text, pattern, released.text);
		assert.equal(cloud.state.views.get("intent-1").intentState, "TAKEN", "состояние не менялось");
	}
});

test("REWORK после возврата: повторный draft того же task_id — отказ с mark_failed, сигнал возврата не стирается", async (t) => {
	const { cloud, c, taskId } = await setupTaken(t);
	assert.equal((await draft(c)).ok, true);
	assert.equal((await c.tool("delegate", { task_id: taskId, executor: "grok" })).ok, true);
	assert.equal((await c.tool("submit_report", { task_id: taskId, report: "отчёт" })).ok, true);
	assert.equal((await c.tool("request_rework", { task_id: taskId, reason: "доделать" })).ok, true);

	cloud.returnToInbox("intent-1", "переделать");
	assert.equal((await c.tool("take", { task_id: "intent-1" })).ok, true);

	const redraft = await draft(c);
	assert.equal(redraft.ok, false, redraft.text);
	assert.match(redraft.text, /заведена до возврата намерения в инбокс/);
	assert.match(redraft.text, /mark_failed/);
	const events = await eventTypes(c, taskId);
	assert.equal(events.filter((type) => type === "TaskDrafted").length, 1);

	// Отказ не перезаписал увиденный reopenedAt: delegate тоже отказывает.
	const delegated = await c.tool("delegate", { task_id: taskId, executor: "grok" });
	assert.equal(delegated.ok, false, delegated.text);
	assert.match(delegated.text, /больше не твоё/);
	assert.equal((await c.tool("mark_failed", { task_id: taskId, reason: "возвращено" })).ok, true);
});

test("опрос изменений: страница из одинаковых intentUpdatedAt не зацикливает курсор", async (t) => {
	const cloud = await startIntentCloud(t, {
		intents: [{ id: "one" }, { id: "two" }, { id: "three" }, { id: "four" }],
		changesLimit: 2,
	});
	const c = startMcp(
		t,
		mcpEnv(tmpDir(), cloud.baseUrl, {
			ACTARI_INTENT_POLL_MS: "100",
			ACTARI_CHANGES_PAGE: "2",
		}),
	);
	await c.tool("register_project", {
		name: "demo",
		root_path: "/tmp/demo",
		cloud_workspace_id: WS.id,
	});
	for (const id of ["one", "two", "three", "four"]) {
		assert.equal((await c.tool("take", { task_id: id })).ok, true);
	}
	// Массовое изменение одним моментом (как применение плана), и одно позже.
	const tie = new Date(Date.now() + 2000).toISOString();
	for (const id of ["one", "two", "three"]) {
		const view = cloud.state.views.get(id);
		Object.assign(view, { priority: "HIGH", intentUpdatedAt: tie });
	}
	const later = cloud.state.views.get("four");
	Object.assign(later, {
		priority: "LOW",
		intentUpdatedAt: new Date(Date.now() + 3000).toISOString(),
	});

	let text = "";
	const arrived = await waitFor(async () => {
		text = (await c.tool("list_tasks")).text;
		return text.includes("(four)");
	});
	assert.ok(arrived, `изменение после группы ничьих не пришло: ${text}`);
	const queries = cloud.state.changesQueries;
	const repeats = queries.filter(
		(since, index) => index > 0 && since === queries[index - 1],
	).length;
	assert.ok(repeats <= 3, `курсор топчется на месте: ${repeats} повторов из ${queries.length}`);
});

function openPollDb(t, path) {
	const db = new DatabaseSync(path);
	t.after(() => db.close());
	// Сервер пишет страницы в эту же БД из другого процесса.
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec(INTENT_CACHE_DDL);
	return db;
}

test("опрос изменений: 1101 запись, перезапуск после 10 страниц, обрыв и повтор без дублей", async (t) => {
	const dir = tmpDir();
	const tie = "2026-10-05T13:00:00.000Z";
	const since = "2026-10-05T12:59:00.000Z";
	const end = "2026-10-05T13:00:10.000Z";
	const views = Array.from({ length: 1101 }, (_, i) => ({
		id: `same-${String(i).padStart(4, "0")}`,
		title: "Задача",
		intentUpdatedAt: tie,
		isMine: i !== 1100,
		priority: "HIGH",
	}));
	const requests = [];
	let fail = true;
	const cloud = await startIntentCloud(t, {
		changesHandler(url, send, req) {
			const cursor = url.searchParams.get("cursor");
			const start = url.searchParams.get("since");
			requests.push({ cursor, start });
			if (cursor === "same-0999" && fail) return req.socket.destroy();
			const available = views.filter(
				(view) => view.intentUpdatedAt > start && (!cursor || view.id > cursor),
			);
			const items = available.slice(0, 100);
			const nextCursor = available.length > items.length ? items.at(-1).id : null;
			return send(200, { items, nextCursor, serverTime: nextCursor ? tie : end });
		},
	});
	const env = mcpEnv(dir, cloud.baseUrl, { ACTARI_INTENT_POLL_MS: "300" });
	const db = openPollDb(t, env.ACTARI_DB);
	const key = changeFeedKey({ url: cloud.baseUrl, token: TOKEN });
	writeIntentMeta(db, `changes_since:${cloud.baseUrl}`, since);
	db.exec("BEGIN");
	for (const view of views) {
		writeIntentView(db, {
			targetUrl: cloud.baseUrl,
			view: { ...view, isMine: true, priority: "LOW", intentUpdatedAt: since },
			markSeen: true,
		});
	}
	db.exec("COMMIT");
	const position = () => JSON.parse(readIntentMeta(db, key) ?? "null");
	const first = startMcp(t, env);
	assert.ok(await waitFor(() => position()?.cursor === "same-0999", 8000), first.getStderr());
	await first.stop();
	assert.deepEqual(position(), { since, cursor: "same-0999" });
	const before = requests.length;
	const retry = startMcp(t, env);
	assert.ok(await waitFor(() => requests.length > before, 5000));
	assert.deepEqual(requests[before], { start: since, cursor: "same-0999" });
	assert.deepEqual(position(), { since, cursor: "same-0999" });
	fail = false;
	assert.ok(await waitFor(() => requests.some((q) => q.start > tie), 6000), retry.getStderr());
	assert.deepEqual(
		requests.slice(0, 10).map((q) => q.cursor),
		[null, ...Array.from({ length: 9 }, (_, i) => views[100 * (i + 1) - 1].id)],
	);
	assert.ok(requests.filter((q) => q.cursor === "same-0999").length >= 2);
	assert.ok(requests.filter((q) => q.start === since).every((q) => q.cursor || q === requests[0]));
	assert.ok(requests.filter((q) => q.start > tie).every((q) => q.cursor === null));
	const message = await retry.tool("list_tasks");
	assert.deepEqual(
		[...message.text.matchAll(/\((same-\d+)\)/g)].map((m) => m[1]),
		views.map((view) => view.id),
	);
	assert.match(message.text, /намерение больше не твоё/);
	assert.doesNotMatch((await retry.tool("list_tasks")).text, /same-/);
});

for (const order of [
	["b", "a"],
	["a", "b"],
]) {
	test(`опрос изменений: два токена на одном адресе, порядок ${order.join(",")}`, async (t) => {
		const dir = tmpDir();
		const initial = {
			id: "shared",
			title: "Задача",
			priority: "LOW",
			isMine: true,
			intentUpdatedAt: "2026-10-05T12:00:00.000Z",
		};
		let owner = "b";
		let time = "2026-10-05T13:00:00.000Z";
		const cloud = await startIntentCloud(t, {
			tokens: order,
			changesHandler(_url, send, req) {
				const isMine = req.headers.authorization === `Bearer ${owner}`;
				const takenBy = { id: owner, name: owner };
				const item = {
					...initial,
					isMine,
					takenBy,
					intentUpdatedAt: time,
					lastIntervention: { kind: "TAKE", by: takenBy, at: time },
				};
				return send(200, { items: [item], nextCursor: null, serverTime: time });
			},
		});
		const targets = order.map((token) => ({
			url: token === "a" ? `${cloud.baseUrl}/api/mcp/journal-sync` : cloud.baseUrl,
			token,
			alias: token,
			journalId: token,
		}));
		const env = cleanEnv({
			ACTARI_DB: join(dir, "journal.db"),
			ACTARI_SCHEMA: SCHEMA,
			ACTARI_SYNC_CONFIG: join(dir, "sync.json"),
			ACTARI_INTENT_POLL_MS: "100",
		});
		writeFileSync(env.ACTARI_SYNC_CONFIG, JSON.stringify({ targets }));
		const db = openPollDb(t, env.ACTARI_DB);
		// Кэш прежней версии знает только адрес. После обновления обе цели
		// должны независимо заметить потерю владения при передаче туда и обратно.
		writeIntentView(db, { targetUrl: cloud.baseUrl, view: initial, markSeen: true });
		writeIntentMeta(db, `changes_since:${cloud.baseUrl}`, initial.intentUpdatedAt);
		const client = startMcp(t, env);
		for (const previous of ["a", "b"]) {
			const since = new Date(Date.parse(time) - 1000).toISOString();
			assert.ok(
				await waitFor(() =>
					targets.every(
						(target) =>
							JSON.parse(readIntentMeta(db, changeFeedKey(target)) ?? "null")?.since === since,
					),
				),
				client.getStderr(),
			);
			for (const target of targets) {
				const queue = readIntentMeta(db, `${changeFeedKey(target)}:notices`) ?? "";
				assert.equal(queue.includes("намерение больше не твоё"), target.token === previous, queue);
			}
			const message = await client.tool("list_tasks");
			assert.equal(message.text.match(/намерение больше не твоё/g)?.length, 1);
			assert.equal(message.text.match(/\(shared\)/g)?.length, 1);
			const count = cloud.state.changesQueries.length;
			assert.ok(await waitFor(() => cloud.state.changesQueries.length >= count + 3));
			assert.doesNotMatch((await client.tool("list_tasks")).text, /\(shared\)/);
			owner = "a";
			time = "2026-10-05T14:00:00.000Z";
		}
	});
}

test("опрос изменений: повторное подключение через connect сохраняет старый адрес со слешем и дату", async (t) => {
	const dir = tmpDir();
	const since = "2026-10-05T12:00:00.000Z";
	const time = "2026-10-05T13:00:00.000Z";
	const view = { id: "reconnect", title: "Задача", isMine: true, intentUpdatedAt: since };
	const cloud = await startIntentCloud(t, {
		changesHandler(url, send) {
			const items =
				url.searchParams.get("since") < time
					? [{ ...view, isMine: false, intentUpdatedAt: time }]
					: [];
			return send(200, { items, nextCursor: null, serverTime: "2026-10-05T14:00:00.000Z" });
		},
	});
	const env = cleanEnv({
		ACTARI_DB: join(dir, "journal.db"),
		ACTARI_SCHEMA: SCHEMA,
		ACTARI_SYNC_CONFIG: join(dir, "sync.json"),
		ACTARI_INTENT_POLL_MS: "150",
	});
	const db = openPollDb(t, env.ACTARI_DB);
	writeIntentView(db, { targetUrl: cloud.baseUrl, view, markSeen: true });
	const raw = `${cloud.baseUrl}/`;
	db.prepare("UPDATE intent_cache SET target_url=?").run(raw);
	writeIntentMeta(db, `changes_since:${raw}`, since);
	const client = startMcp(t, env);
	const connected = await client.tool("connect", { url: raw, token: TOKEN, journal_id: "same" });
	assert.match(connected.text, /подключено:/);
	assert.ok(await waitFor(() => cloud.state.changesQueries.length >= 2));
	assert.equal(cloud.state.changesQueries[0], since);
	assert.match((await client.tool("list_tasks")).text, /намерение больше не твоё/);
	assert.doesNotMatch((await client.tool("list_tasks")).text, /\(reconnect\)/);
});

test("опрос изменений: старый адрес с journal-sync сохраняет курсор, сравнение и очередь при перезапуске", async (t) => {
	const dir = tmpDir();
	const since = "2026-10-05T12:00:00.000Z";
	const time = "2026-10-05T13:00:00.000Z";
	const view = { id: "carried", title: "Задача", isMine: false, intentUpdatedAt: time };
	const requests = [];
	const cloud = await startIntentCloud(t, {
		changesHandler(url, send) {
			requests.push(Object.fromEntries(url.searchParams));
			return send(200, { items: [view], serverTime: time, nextCursor: null });
		},
	});
	const env = mcpEnv(dir, cloud.baseUrl, { ACTARI_INTENT_POLL_MS: "120" });
	const db = openPollDb(t, env.ACTARI_DB);
	const target = { url: cloud.baseUrl, token: TOKEN };
	const base = changeFeedKey(target);
	const rawUrl = `${cloud.baseUrl}/api/mcp/journal-sync/`;
	const old = base.replace(cloud.baseUrl, rawUrl);
	writeIntentView(db, { targetUrl: cloud.baseUrl, view, markSeen: true });
	db.prepare("UPDATE intent_cache SET target_url=?").run(rawUrl);
	const cursor = "keep-me";
	writeIntentMeta(db, old, JSON.stringify({ since, cursor }));
	writeIntentMeta(
		db,
		`${old}:view:carried`,
		JSON.stringify({ ...view, isMine: true, intentUpdatedAt: since }),
	);
	writeIntentMeta(db, `${old}:notices`, JSON.stringify(["Уже в очереди"]));
	const unrelated = changeFeedKey({ ...target, url: `${cloud.baseUrl}/other` });
	writeIntentMeta(db, `${unrelated}:notices`, JSON.stringify(["Другое облако"]));
	const client = startMcp(t, env);
	assert.ok(await waitFor(() => requests.length >= 2), client.getStderr());
	assert.deepEqual(requests[0], { since, cursor });
	const msg = await client.tool("list_tasks");
	assert.match(msg.text, /Уже в очереди/);
	assert.match(msg.text, /намерение больше не твоё/);
	assert.doesNotMatch(msg.text, /Другое облако/);
	assert.doesNotMatch((await client.tool("list_tasks")).text, /Уже в очереди|\(carried\)/);
	assert.ok(readIntentMeta(db, `${unrelated}:notices`));
});

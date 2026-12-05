// Первый запуск на чистом окружении: пакет из `npm pack`, пустой HOME, тестовый
// репозиторий с коммитом, CLAUDE.md и .env с маркером. Проверяет путь скиллов
// actari + feature «Check what's done»: паспорт без значений из .env, две записи
// паспорта = одна запись по заголовку, проверка сделанного до ACCEPTED с разделом
// checks:, репозиторий не тронут, инструменты скиллов есть в tools/list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { cleanEnv, startMcp } from "./support/intent-cloud.mjs";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const MARKER = "leak-check-123";

// Те же правила разбора, что в quickstart.test.mjs: имя инструмента в обратных кавычках.
const NOT_TOOLS = new Set([
	"actari",
	"intent_task_id",
	"task_text",
	"task_id",
	"subagent",
	"inline",
	"rework",
	"failed",
	"ref",
	"notes",
	"accept",
	"executor",
	"headless",
	"claude",
	"claude_code",
	"opencode",
	"codex",
	"proposed",
	"queued",
	"unavailable",
	"no_map",
	"not_found",
	"ok",
	"spec",
	"plan",
	"adr",
	"decision",
	"note",
	"doc",
	"read",
	"write",
	"draft",
	"report",
	"acceptance",
	"intent",
	"session",
	"usage_file",
	"total_tokens",
	"subagent_tokens",
	"duration_minutes",
	"last_commit",
	"root_path",
	"acceptance_criteria",
	"accept_requires_evidence",
	"draft_requires_artifact",
	"agent_id",
	"session_id",
	"check",
	"agentid",
	"feature",
	"passport",
	"tasks",
	"bootstrap",
	"slug",
	"text",
	"title",
	"evidence",
	"discovered_from",
	"date",
	"role",
	"source",
	"task_name",
	"spawn_agent",
	"thread_id",
]);

function toolNamesIn(text) {
	const names = new Set();
	for (const [, span] of text.matchAll(/`([^`\n]*)`/g)) {
		const m = span.match(/^([a-z]+(?:_[a-z]+)*)(?: \{.*\})?$/);
		if (m) names.add(m[1]);
	}
	return names;
}

function git(cwd, ...args) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

test("first run: паспорт без секретов, проверка сделанного до ACCEPTED, репозиторий цел", async (t) => {
	const tmp = mkdtempSync(join(tmpdir(), "actari-firstrun-"));

	// 1. Пакет ровно как в npm.
	const pack = spawnSync("npm", ["pack", "--pack-destination", tmp, "--silent"], {
		cwd: PKG,
		encoding: "utf8",
	});
	assert.equal(pack.status, 0, pack.stderr);
	const tarball = join(tmp, pack.stdout.trim().split("\n").pop());
	const unpacked = join(tmp, "unpacked");
	mkdirSync(unpacked);
	const untar = spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" });
	assert.equal(untar.status, 0, untar.stderr);
	const pkgDir = join(unpacked, "package");
	assert.equal(existsSync(join(pkgDir, "passport.mjs")), true, "passport.mjs в архиве");

	// 2. Пустой HOME и тестовый репозиторий: коммит, CLAUDE.md, .env с маркером.
	const home = mkdtempSync(join(tmpdir(), "actari-firstrun-home-"));
	const repo = mkdtempSync(join(tmpdir(), "actari-firstrun-repo-"));
	git(repo, "init", "-q");
	git(repo, "config", "user.email", "t@example.test");
	git(repo, "config", "user.name", "Tester");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({ name: "demo-app", scripts: { test: "node --test" } }),
	);
	writeFileSync(join(repo, "CLAUDE.md"), "# Rules\nWrite tests first.\n");
	writeFileSync(join(repo, ".env"), `SECRET_VALUE=${MARKER}\n`);
	writeFileSync(join(repo, "a.txt"), "hello\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "feat: первый коммит");
	const statusBefore = git(repo, "status", "--porcelain");

	const env = cleanEnv({ HOME: home });
	delete env.ACTARI_SCHEMA;
	const c = startMcp(t, env, join(pkgDir, "server.mjs"));

	// 3. Инструменты обоих скиллов есть в tools/list.
	const list = await c.call("tools/list", {});
	const available = new Set(list.result.tools.map((tool) => tool.name));
	assert.ok(available.has("collect_passport"), "collect_passport в tools/list");
	for (const skillName of ["actari", "feature"]) {
		const skill = readFileSync(join(pkgDir, "skills", skillName, "SKILL.md"), "utf8");
		const named = [...toolNamesIn(skill)].filter((n) => !NOT_TOOLS.has(n));
		assert.ok(named.length >= 8, `в скилле ${skillName} слишком мало инструментов: ${named}`);
		for (const name of named) {
			assert.ok(
				available.has(name),
				`скилл ${skillName} называет «${name}», такого инструмента нет`,
			);
		}
	}
	const actariSkill = readFileSync(join(pkgDir, "skills", "actari", "SKILL.md"), "utf8");
	assert.ok(
		toolNamesIn(actariSkill).has("collect_passport"),
		"скилл actari называет collect_passport",
	);

	// 4. register_project → collect_passport: нет маркера, нет файла .env среди прочитанных.
	let r = await c.tool("resolve_project", { path: repo });
	assert.equal(r.ok, true, r.text);
	assert.equal(r.data.matches.length, 0);
	r = await c.tool("register_project", { name: "demo", root_path: repo });
	assert.equal(r.ok, true, r.text);

	r = await c.tool("collect_passport", { root_path: repo });
	assert.equal(r.ok, true, r.text);
	assert.ok(!r.text.includes(MARKER), "значения из .env нет в паспорте");
	const last = r.text.match(/^last_commit: ([0-9a-f]+) (.+)$/m);
	assert.ok(last, `last_commit в ответе: ${r.text.slice(0, 200)}`);
	const [, hash, subject] = last;
	assert.equal(subject, "feat: первый коммит");
	const passportBody = r.text;

	// 5. Паспорт дважды: одна запись по заголовку.
	const title = "passport: demo";
	for (const body of [passportBody, `${passportBody}\n(refresh)`]) {
		r = await c.tool("record_artifact", { project: "demo", kind: "doc", title, body });
		assert.equal(r.ok, true, r.text);
	}
	r = await c.tool("list_artifacts", { project: "demo", kind: "doc" });
	assert.equal(r.ok, true, r.text);
	assert.deepEqual([...new Set(r.data.map((a) => a.title))], [title]);

	// 6. «Check what's done»: задача по готовому коммиту до ACCEPTED.
	r = await c.tool("draft_task", {
		project: "demo",
		slug: "check-1",
		title: `Check done work: ${hash} ${subject}`,
		task_text: `Check of done work: commit ${hash}\n\nFiles are not changed.`,
	});
	assert.equal(r.ok, true, r.text);
	const taskId = r.data.task_id;
	r = await c.tool("delegate", { task_id: taskId, executor: "subagent" });
	assert.equal(r.ok, true, r.text);
	r = await c.tool("submit_report", {
		task_id: taskId,
		report: `Commit ${hash}: adds a.txt, package.json, CLAUDE.md. No files changed.`,
	});
	assert.equal(r.ok, true, r.text);

	const verdict = [
		"verdict: accept",
		"evidence: node --test → 1 pass",
		"architecture: нет",
		"findings: none",
		"checks:",
		"- ran: node --test → 1 pass, 0 fail",
		"- not verified: browser behaviour",
	].join("\n");
	const acceptance = `acceptance: ${taskId}`;
	r = await c.tool("record_artifact", {
		project: "demo",
		kind: "note",
		task_id: taskId,
		title: acceptance,
		body: verdict,
	});
	assert.equal(r.ok, true, r.text);
	r = await c.tool("accept", { task_id: taskId, evidence: "node --test → 1 pass" });
	assert.equal(r.ok, true, r.text);
	assert.equal(r.data.status, "ACCEPTED");

	r = await c.tool("get_task", { task_id: taskId });
	assert.equal(r.data.task.status, "ACCEPTED");
	assert.ok(r.data.artifacts.some((a) => a.title === acceptance));

	// 7. Репозиторий не тронут.
	assert.equal(git(repo, "status", "--porcelain"), statusBefore);
	assert.equal(git(repo, "status", "--porcelain"), "", "git status --porcelain пуст");
});

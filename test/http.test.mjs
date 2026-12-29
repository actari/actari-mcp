import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SERVER, startMcp, waitFor } from "./support/intent-cloud.mjs";

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "actari-http-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const db = join(home, "journal.db");
	const env = { HOME: home, ACTARI_DB: db, ACTARI_HTTP_PORT: "0" };
	return { home, db, env, file: join(home, "http-headers.json") };
}

async function start(t, { env, file }) {
	const child = spawn(process.execPath, [SERVER, "--http"], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = once(child, "exit");
	const stop = async () => {
		if (child.exitCode === null) child.kill();
		await exited;
	};
	t.after(stop);
	const address = () => stderr.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
	assert.ok((await waitFor(() => address() || child.exitCode !== null, 8000)) && address(), stderr);
	const { Authorization } = JSON.parse(readFileSync(file, "utf8"));
	assert.match(Authorization, /^Bearer [0-9a-f]{64}$/);
	assert.ok(!stderr.includes(Authorization.slice(7)));
	const headers = {
		Authorization,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	const post = (body, options = {}) =>
		fetch(address(), { method: "POST", headers, body: JSON.stringify(body), ...options });
	async function call(method, params = {}, id = 1) {
		const response = await post({ jsonrpc: "2.0", id, method, params });
		assert.equal(response.status, 200);
		const reply = await response.json();
		assert.equal(reply.id, id);
		return reply;
	}
	async function tool(name, args) {
		const { result } = await call("tools/call", { name, arguments: args });
		assert.ok(!result.isError, result.content[0].text);
		return JSON.parse(result.content[0].text);
	}
	return { post, headers, call, tool, stop, address: address() };
}

test("HTTP: локальный ключ закрыт, сохраняется после перезапуска, отказы не пишут в журнал", async (t) => {
	const f = fixture(t);
	const c = await start(t, f);
	if (process.getuid) assert.equal(statSync(f.file).mode & 0o777, 0o600);
	const msg = {
		jsonrpc: "2.0",
		method: "tools/call",
		params: { name: "register_project", arguments: { name: "demo", root_path: "/demo" } },
	};
	assert.equal((await c.post({ ...msg, id: 1 }, { headers: {} })).status, 401);
	assert.equal(
		(
			await c.post(
				{ ...msg, id: 1 },
				{ headers: { ...c.headers, Authorization: "Bearer invalid" } },
			)
		).status,
		401,
	);
	assert.equal(
		(await c.post({ ...msg, id: 1 }, { headers: { ...c.headers, Origin: "https://example.org" } }))
			.status,
		403,
	);
	// fetch подставляет свой Host. Для проверки заголовка нужен обычный HTTP-запрос.
	const wrongHost = request(c.address, {
		method: "POST",
		headers: { ...c.headers, Host: "example.org" },
	});
	const response = once(wrongHost, "response");
	wrongHost.end(JSON.stringify({ ...msg, id: 1 }));
	const [rejected] = await response;
	rejected.resume();
	assert.equal(rejected.statusCode, 403);
	assert.equal((await c.post(msg)).status, 400);
	assert.equal((await c.post(msg, { body: "{" })).status, 400);
	assert.equal(
		(await c.post(msg, { headers: { ...c.headers, "Content-Type": "text/plain" } })).status,
		415,
	);
	assert.equal((await fetch(c.address, { headers: c.headers })).status, 405);
	assert.deepEqual(await c.tool("list_projects", {}), []);
	assert.equal((await c.call("unsupported")).error.code, -32601);
	assert.equal(
		(await c.call("tools/call", { name: "register_project", arguments: {} })).result.isError,
		true,
	);
	assert.equal((await c.post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
	await c.stop();
	const next = await start(t, f);
	assert.equal(next.headers.Authorization, c.headers.Authorization);
	assert.deepEqual((await next.call("ping", {}, 0)).result, {});
});

test("HTTP: 18 клиентов с одинаковыми id, поиск по cwd и чтение тех же данных через stdio", async (t) => {
	const f = fixture(t);
	const c = await start(t, f);
	const init = (await c.call("initialize", { protocolVersion: "2025-03-26" }, "same")).result;
	assert.equal(init.serverInfo.name, "actari");
	assert.equal(init.protocolVersion, "2025-03-26");
	assert.match(init.instructions, /cwd/);
	const prompts = (await c.call("prompts/list")).result.prompts;
	assert.ok(prompts.length);
	assert.ok(
		(await c.call("prompts/get", { name: prompts[0].name, arguments: {} })).result.messages.length,
	);
	const ids = await Promise.all(
		Array.from({ length: 18 }, async (_, i) => {
			const project = `client-${String(i).padStart(2, "0")}`;
			const root_path = `/clients/${project}`;
			await c.tool("register_project", { name: project, root_path });
			const matches = await c.tool("resolve_project", { path: `${root_path}/src` });
			assert.deepEqual(
				matches.matches.map((m) => m.name),
				[project],
			);
			const { id } = await c.tool("record_artifact", {
				project,
				kind: "note",
				title: "Cache",
				body: "Cache invalidation",
			});
			assert.equal((await c.tool("get_artifact", { id })).project, project);
			return id;
		}),
	);
	assert.equal(new Set(ids).size, 18);
	for (const project of ["client-00", "client-17"]) {
		const { artifacts } = await c.tool("search_precedents", {
			query: "invalidation",
			cwd: `/clients/${project}/src`,
			limit: 18,
		});
		assert.equal(artifacts[0].project, project);
		assert.equal(artifacts.length, 18);
	}
	const stdio = startMcp(t, f.env);
	assert.equal((await stdio.tool("list_projects", {})).data.length, 18);
	const names = ({ result }) => result.tools.map((tool) => tool.name);
	assert.deepEqual(names(await stdio.call("tools/list", {})), names(await c.call("tools/list")));
	const db = new DatabaseSync(f.db, { readOnly: true });
	try {
		assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
		assert.equal(db.prepare("SELECT count(*) AS n FROM artifacts").get().n, 18);
	} finally {
		db.close();
	}
});

test("HTTP: отклоняет некорректный порт и небезопасный ключ без вывода секрета", (t) => {
	const { file, env } = fixture(t);
	const fail = (extra, pattern) => {
		const result = spawnSync(process.execPath, [SERVER, "--http"], {
			env: { ...env, ...extra },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(result.status, 1);
		assert.match(result.stderr, pattern);
		assert.ok(!result.stderr.includes("secret-value"));
	};
	fail({ ACTARI_HTTP_PORT: "invalid" }, /ACTARI_HTTP_PORT/);
	writeFileSync(file, "secret-value", { mode: 0o600 });
	fail({}, /invalid HTTP headers/);
	if (process.getuid) {
		chmodSync(file, 0o644);
		fail({}, /private file/);
	}
});

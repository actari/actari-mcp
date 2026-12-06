// Контракт фраз для агента: каждая фраза из agent-phrases.json названа в
// описании своего скилла, у скилла есть раздел, инструкции сервера её несут.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_PHRASES, formatAgentPhrases, phraseStem, skillRef } from "../agent-phrases.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillText = (name) => readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf8");
const description = (text) => text.match(/^description: (.+)$/m)?.[1] ?? "";

test("фразы: поля заполнены, id уникальны", () => {
	assert.ok(AGENT_PHRASES.length >= 5);
	const ids = new Set();
	for (const p of AGENT_PHRASES) {
		for (const key of ["id", "ru", "en", "skill", "section", "route"]) {
			assert.ok(typeof p[key] === "string" && p[key].trim(), `${p.id}: поле ${key}`);
		}
		assert.ok(!ids.has(p.id), `id ${p.id} повторяется`);
		ids.add(p.id);
	}
});

test("фразы: описание скилла называет фразу на обоих языках, раздел есть", () => {
	for (const p of AGENT_PHRASES) {
		const text = skillText(p.skill);
		const desc = description(text).toLowerCase();
		for (const lang of ["ru", "en"]) {
			const stem = phraseStem(p[lang]).toLowerCase();
			assert.ok(desc.includes(stem), `${p.id}: description скилла ${p.skill} содержит «${stem}»`);
		}
		assert.ok(text.includes(p.section), `${p.id}: в скилле ${p.skill} есть раздел «${p.section}»`);
	}
});

test("фразы: описания скиллов не длиннее 1024 символов", () => {
	for (const name of new Set(AGENT_PHRASES.map((p) => p.skill))) {
		assert.ok(description(skillText(name)).length <= 1024, `description ${name} ≤ 1024`);
	}
});

test("фразы: блок инструкций несёт фразу, скилл, раздел и маршрут", () => {
	const block = formatAgentPhrases();
	for (const p of AGENT_PHRASES) {
		for (const part of [p.ru, p.en, `скилл ${skillRef(p.skill)}`, `«${p.section}»`, p.route]) {
			assert.ok(block.includes(part), `${p.id}: в инструкциях есть ${part}`);
		}
	}
});

test("фразы: файлы контракта входят в npm-пакет", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	for (const f of ["agent-phrases.json", "agent-phrases.mjs"]) {
		assert.ok(pkg.files.includes(f), `${f} в files`);
	}
});

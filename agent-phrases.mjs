// Фразы человека для агента — единый источник в agent-phrases.json.
// Инструкции сервера собираются отсюда; веб берёт тексты из того же JSON;
// тесты сверяют описание скилла и раздел с каждой фразой.
import { readFileSync } from "node:fs";

export const AGENT_PHRASES = JSON.parse(
	readFileSync(new URL("./agent-phrases.json", import.meta.url), "utf8"),
).phrases;

/** Имя скилла так, как его зовут в плагине: actari, actari:feature. */
export function skillRef(skill) {
	return skill === "actari" ? "actari" : `actari:${skill}`;
}

/** Начало фразы до первого «…» — по нему агент узнаёт фразу. */
export function phraseStem(text) {
	return text.split("…")[0].replace(/[\s:,]+$/, "");
}

/** Блок инструкций initialize: каждая фраза — скилл, раздел и маршрут по инструментам. */
export function formatAgentPhrases(phrases = AGENT_PHRASES) {
	return [
		"Фразы человека для агента (их даёт облако на экранах и в справке) — открой названный скилл и иди по разделу, отвечай на языке фразы:",
		...phrases.map(
			(p) =>
				`- «${p.ru}» («${p.en}») — скилл ${skillRef(p.skill)}, раздел «${p.section}»: ${p.route}`,
		),
	].join("\n");
}

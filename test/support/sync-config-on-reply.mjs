// Пока сервер отвечает на запись события, другой процесс может успеть заменить
// sync.json. Воспроизводим этот порядок в том же такте, до фоновых обработчиков.
import { existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import "../../server.mjs";

const config = join(dirname(process.env.ACTARI_DB), "sync.json");
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
	if (existsSync(`${config}.next`)) renameSync(`${config}.next`, config);
	return write(...args);
};

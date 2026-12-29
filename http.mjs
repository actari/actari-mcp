// Streamable HTTP для одного пользователя. Без SSE и состояния клиента:
// каждый POST получает собственный ответ, даже когда id у чатов совпадают.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

import { readEnv } from "./env.mjs";

const HOST = "127.0.0.1";
const MAX_BODY = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 128;

function localAuthorization(file) {
	try {
		writeFileSync(
			file,
			JSON.stringify({
				Authorization: `Bearer ${randomBytes(32).toString("hex")}`,
			}),
			{
				flag: "wx",
				mode: 0o600,
			},
		);
	} catch (err) {
		if (err.code !== "EEXIST") throw err;
	}
	const info = lstatSync(file);
	if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
		throw new Error("actari: HTTP headers must be a private file owned by the current user (0600)");
	}
	const invalid = new Error("actari: invalid HTTP headers file");
	let headers;
	try {
		headers = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		throw invalid;
	}
	if (
		typeof headers?.Authorization !== "string" ||
		!/^Bearer [0-9a-f]{64}$/.test(headers.Authorization)
	)
		throw invalid;
	return Buffer.from(headers.Authorization);
}

export function startHttp(handle, dbPath) {
	const rawPort = readEnv("HTTP_PORT") ?? "47682";
	if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) > 65535)
		throw new Error("actari: invalid ACTARI_HTTP_PORT");
	const secret = localAuthorization(
		readEnv("HTTP_HEADERS") ?? join(dirname(dbPath), "http-headers.json"),
	);
	let active = 0;
	const server = createServer(async (req, res) => {
		const reject = (status) => res.writeHead(status).end();
		if (req.headers.host !== `${HOST}:${req.socket.localPort}` || req.headers.origin !== undefined)
			return reject(403);
		if (req.url !== "/mcp") return reject(404);
		const supplied = Buffer.from(req.headers.authorization ?? "");
		if (supplied.length !== secret.length || !timingSafeEqual(secret, supplied))
			return res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
		if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
		if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
			return reject(415);
		if (active >= MAX_IN_FLIGHT) return reject(503);
		if (Number(req.headers["content-length"]) > MAX_BODY) return reject(413);
		active++;
		try {
			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > MAX_BODY) return reject(413);
				chunks.push(chunk);
			}
			const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return reject(400);
			if (msg.id === undefined && msg.method.startsWith("notifications/")) return reject(202);
			if (typeof msg.id !== "number" && typeof msg.id !== "string") return reject(400);
			const reply = await handle(msg);
			if (!res.destroyed) {
				const body = JSON.stringify(reply);
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				});
				res.end(body);
			}
		} catch (err) {
			if (!res.destroyed) reject(err instanceof SyntaxError ? 400 : 500);
		} finally {
			active--;
		}
	});
	server.listen(Number(rawPort), HOST, () => {
		console.error(`actari: http://${HOST}:${server.address().port}/mcp`);
	});
	// Закончить уже принятые вызовы перед остановкой службы.
	for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
}

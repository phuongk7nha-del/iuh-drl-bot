import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(__dirname, "index.html"), "utf8");
const preferredPort = Number(process.env.PREVIEW_PORT || 8080);

function listen(port) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE" && port < preferredPort + 5) {
      listen(port + 1);
    } else {
      console.error("[preview] Server error:", err.message);
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[preview] IUH ĐRL UI Preview running at http://localhost:${port}`);
  });
}

listen(preferredPort);

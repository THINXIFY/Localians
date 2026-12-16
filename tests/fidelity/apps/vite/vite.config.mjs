import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

// Generates many small source modules, like a real React app: Vite serves each one as its own request.
const generated = path.join(import.meta.dirname, "src", "generated");
const COUNT = 240;
fs.mkdirSync(generated, { recursive: true });
for (let i = 0; i < COUNT; i++) {
  const file = path.join(generated, `widget${i}.js`);
  const code = `import { h } from "../h.js";\nexport default function Widget${i}() { return h("li", { "data-widget": ${i} }, "Widget ${i}"); }\n`;
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== code) fs.writeFileSync(file, code);
}
fs.writeFileSync(
  path.join(generated, "index.js"),
  `${Array.from({ length: COUNT }, (_, i) => `import W${i} from "./widget${i}.js";`).join("\n")}\nexport default [${Array.from({ length: COUNT }, (_, i) => `W${i}`).join(", ")}];\n`,
);

function api() {
  return {
    name: "fidelity-api",
    configureServer(server) {
      server.middlewares.use("/api/items", (req, res) => {
        const url = new URL(req.url, "http://x");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ items: ["one", "two", "three"], query: url.searchParams.get("tag") }));
      });
      server.middlewares.use("/api/echo", (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.statusCode = 201;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ hello: JSON.parse(Buffer.concat(chunks).toString()).name, method: req.method }));
        });
      });
      server.middlewares.use("/api/events", (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        let n = 0;
        const timer = setInterval(() => {
          n++;
          res.write(n < 4 ? `data: tick${n}\n\n` : "event: done\ndata: end\n\n");
          if (n >= 4) {
            clearInterval(timer);
            res.end();
          }
        }, 300);
        req.on("close", () => clearInterval(timer));
      });
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [api()],
  server: { port: Number(process.env.FIDELITY_VITE_PORT ?? 5184), strictPort: true },
});

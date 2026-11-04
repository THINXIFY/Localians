const $ = (id) => document.querySelector(`[data-testid=${id}]`);

fetch("/api/items?tag=a%20b")
  .then((r) => r.json())
  .then((d) => {
    $("items").innerHTML = [...d.items, d.query].map((i) => `<li>${i}</li>`).join("");
  });

document.getElementById("echo").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: e.target.name.value }) });
  $("echo-reply").textContent = `${res.status} ${(await res.json()).hello}`;
});

const ticks = [];
const source = new EventSource("/events");
source.onmessage = (e) => {
  ticks.push(e.data);
  $("events").textContent = ticks.join(",");
};
source.addEventListener("done", () => source.close());

const log = [];
const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
ws.onmessage = (e) => {
  log.push(e.data);
  $("ws").textContent = log.join(",");
  if (e.data === "welcome") ws.send("ping");
};

if (window.__bigScript === 400000) $("hydrated").textContent = "hydrated";

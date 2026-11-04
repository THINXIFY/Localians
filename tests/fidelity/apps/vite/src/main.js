import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { h } from "./h.js";
import widgets from "./generated/index.js";
import { HMR_TEXT } from "./hmr.js";
import hero from "./hero.png";
import "./style.css";

function Counter() {
  const [n, setN] = useState(0);
  return h("button", { "data-testid": "counter", onClick: () => setN(n + 1) }, `Clicked ${n}`);
}

function Items() {
  const [items, setItems] = useState(null);
  useEffect(() => {
    fetch("/api/items?tag=a%20b").then((r) => r.json()).then(setItems, () => setItems("error"));
  }, []);
  if (!items) return h("p", null, "Loading items…");
  if (items === "error") return h("p", { "data-testid": "items-error" }, "Items failed");
  return h("ul", { "data-testid": "items" }, ...items.items.map((i) => h("li", { key: i }, i)), h("li", { key: "q" }, items.query));
}

function EchoForm() {
  const [reply, setReply] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    const res = await fetch("/api/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: e.target.name.value }) });
    setReply(`${res.status} ${(await res.json()).hello}`);
  };
  return h("form", { onSubmit: submit }, h("input", { name: "name", defaultValue: "visitor" }), h("button", { type: "submit", "data-testid": "echo-submit" }, "Send"), h("output", { "data-testid": "echo-reply" }, reply));
}

function Events() {
  const [ticks, setTicks] = useState([]);
  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onmessage = (e) => setTicks((t) => [...t, e.data]);
    source.addEventListener("done", () => source.close());
    return () => source.close();
  }, []);
  return h("p", { "data-testid": "events" }, ticks.join(","));
}

function Hydrated() {
  const [t, setT] = useState("");
  useEffect(() => setT("hydrated"), []);
  return h("p", { "data-testid": "hydrated" }, t);
}

function App() {
  return h(
    "main",
    null,
    h("section", { "data-testid": "hero" }, h("h1", { className: "styled-marker" }, "Fidelity hero"), h("p", { "data-testid": "hmr" }, HMR_TEXT), h("img", { src: hero, alt: "Hero", width: 128, height: 128, "data-testid": "hero-image" })),
    h("section", { "data-testid": "features" }, h("ul", null, ...widgets.map((W, i) => h(W, { key: i })))),
    h("section", { "data-testid": "counter-section" }, h(Counter)),
    h("section", { "data-testid": "items-section" }, h(Items)),
    h("section", { "data-testid": "form-section" }, h(EchoForm)),
    h("section", { "data-testid": "events-section" }, h(Events)),
    h("section", { "data-testid": "time-section" }, h(Hydrated)),
  );
}

createRoot(document.getElementById("root")).render(h(App));

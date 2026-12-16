"use client";
import { useEffect, useState } from "react";

export function Counter() {
  const [n, setN] = useState(0);
  return <button data-testid="counter" onClick={() => setN(n + 1)}>Clicked {n}</button>;
}

export function Items() {
  const [items, setItems] = useState(null);
  useEffect(() => {
    fetch("/api/items?limit=3&tag=a%20b").then((r) => r.json()).then(setItems, () => setItems("error"));
  }, []);
  if (items === null) return <p>Loading items…</p>;
  if (items === "error") return <p data-testid="items-error">Items failed</p>;
  return <ul data-testid="items">{items.items.map((i) => <li key={i}>{i}</li>)}<li>{items.query}</li></ul>;
}

export function EchoForm() {
  const [reply, setReply] = useState("");
  async function submit(e) {
    e.preventDefault();
    const res = await fetch("/api/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: e.target.name.value }) });
    setReply(`${res.status} ${(await res.json()).hello}`);
  }
  return (
    <form onSubmit={submit}>
      <input name="name" defaultValue="visitor" />
      <button type="submit" data-testid="echo-submit">Send</button>
      <output data-testid="echo-reply">{reply}</output>
    </form>
  );
}

export function Events() {
  const [ticks, setTicks] = useState([]);
  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onmessage = (e) => setTicks((t) => [...t, e.data]);
    source.addEventListener("done", () => source.close());
    return () => source.close();
  }, []);
  return <p data-testid="events">{ticks.join(",")}</p>;
}

export function ServerTime() {
  const [t, setT] = useState("");
  useEffect(() => setT("hydrated"), []);
  return <p data-testid="hydrated">{t}</p>;
}

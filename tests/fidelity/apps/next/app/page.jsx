import Image from "next/image";
import Link from "next/link";
import { Counter, Items, EchoForm, Events, ServerTime } from "./client";
import { action } from "./actions";
import { HMR_TEXT } from "./hmr";

const features = Array.from({ length: 12 }, (_, i) => `Feature ${i + 1}`);

export default function Home() {
  return (
    <main>
      <section data-testid="hero">
        <h1 className="styled-marker">Fidelity hero</h1>
        <p data-testid="hmr">{HMR_TEXT}</p>
        <Image src="/hero.png" alt="Hero" width={128} height={128} priority data-testid="hero-image" />
      </section>
      <section data-testid="features">
        <ul>{features.map((f) => <li key={f}>{f}</li>)}</ul>
      </section>
      <section data-testid="counter-section"><Counter /></section>
      <section data-testid="items-section"><Items /></section>
      <section data-testid="form-section"><EchoForm /></section>
      <section data-testid="events-section"><Events /></section>
      <section data-testid="time-section"><ServerTime /></section>
      <section data-testid="action-section">
        <form action={action}>
          <input name="word" defaultValue="tunnel" />
          <button type="submit">Run server action</button>
        </form>
      </section>
      <section data-testid="links">
        <Link href="/products/beta" data-testid="product-link">Beta product</Link>{" "}
        <a href="/big.bin" data-testid="big-link">Big file</a>
      </section>
    </main>
  );
}

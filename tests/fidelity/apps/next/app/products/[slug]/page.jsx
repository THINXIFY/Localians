export default async function Product({ params, searchParams }) {
  const { slug } = await params;
  const { from } = await searchParams;
  return (
    <main>
      <section data-testid="product">
        <h1>Product {slug}</h1>
        <p data-testid="product-from">{from ?? "direct"}</p>
      </section>
    </main>
  );
}

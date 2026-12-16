export function GET(request) {
  const url = new URL(request.url);
  return Response.json({ items: ["one", "two", "three"].slice(0, Number(url.searchParams.get("limit") ?? 3)), query: url.searchParams.get("tag") });
}

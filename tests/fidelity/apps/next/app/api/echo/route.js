export async function POST(request) {
  const body = await request.json();
  return Response.json({ hello: body.name }, { status: 201 });
}

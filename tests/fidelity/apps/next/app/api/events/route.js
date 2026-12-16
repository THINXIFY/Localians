export const dynamic = "force-dynamic";

export function GET() {
  const encoder = new TextEncoder();
  let n = 0;
  let timer;
  const stream = new ReadableStream({
    start(controller) {
      timer = setInterval(() => {
        n++;
        controller.enqueue(encoder.encode(n < 4 ? `data: tick${n}\n\n` : "event: done\ndata: end\n\n"));
        if (n >= 4) {
          clearInterval(timer);
          controller.close();
        }
      }, 300);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

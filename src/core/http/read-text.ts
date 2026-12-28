/** Reads a body as text, or null if it has more than `maxBytes`. */
export async function readTextWithin(
  { body }: { readonly body: ReadableStream<unknown> | null },
  maxBytes: number,
): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

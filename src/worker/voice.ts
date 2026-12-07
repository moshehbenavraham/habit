import { InputError } from "./data.ts";
import { record } from "./http.ts";
import { INPUT_LIMIT } from "./language-model.ts";

export const VOICE_MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_BYTES = 256 * 1024;
const MAX_SECONDS = 30;
export const VOICE_HELP = "Send a voice note up to 30 seconds and 256 KiB, or use text or /log.";

export function voiceFileId(voice: Record<string, unknown>) {
  const { file_id: id, duration, file_size: size } = voice;
  if (typeof id !== "string" || !/^[\w-]{1,250}$/.test(id) ||
    typeof duration !== "number" || !Number.isInteger(duration) || duration < 0 || duration > MAX_SECONDS ||
    (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_BYTES))) {
    throw new InputError(VOICE_HELP);
  }
  return id;
}

async function downloadVoice(botToken: string, fileId: string, signal: AbortSignal, request: typeof fetch) {
  const bot = "https://api.telegram.org";
  const metadata = await request(`${bot}/bot${botToken}/getFile`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId }), signal,
  });
  if (!metadata.ok) throw new Error("voice_file");
  const data = record(await metadata.json());
  const file = record(data?.result);
  const path = file?.file_path;
  if (data?.ok !== true || typeof path !== "string" || !/^[\w/-]+\.[\w-]+$/.test(path) ||
    path.startsWith("/") || (typeof file?.file_size === "number" && file.file_size > MAX_BYTES)) {
    throw new InputError(VOICE_HELP);
  }
  const response = await request(`${bot}/file/bot${botToken}/${path}`, { signal });
  if (!response.ok || !response.body) throw new Error("voice_download");
  if (Number(response.headers.get("Content-Length")) > MAX_BYTES) {
    await response.body.cancel();
    throw new InputError(VOICE_HELP);
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > MAX_BYTES) {
        await reader.cancel();
        throw new InputError(VOICE_HELP);
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (!length) throw new InputError("I could not hear any speech. Send text or use /log.");
  return bytes.subarray(0, length);
}

function encodeAudio(audio: Uint8Array) {
  let binary = "";
  for (let from = 0; from < audio.length; from += 8192) {
    binary += String.fromCharCode(...audio.subarray(from, from + 8192));
  }
  return btoa(binary);
}

export async function transcribeVoice(
  ai: Ai, botToken: string, fileId: string, consent: () => Promise<boolean>, request = fetch,
  signal = AbortSignal.timeout(15_000),
) {
  const audio = await downloadVoice(botToken, fileId, signal, request);
  if (!await consent()) throw new InputError("AI logging is off.");
  signal.throwIfAborted();
  const output = record(await ai.run(VOICE_MODEL, {
    audio: encodeAudio(audio), task: "transcribe", vad_filter: true, condition_on_previous_text: false,
  }, { signal }));
  const neurons = record(output?.usage)?.neurons;
  if (typeof neurons === "number" && Number.isFinite(neurons)) console.log("voice_neurons", neurons);
  const text = typeof output?.text === "string" ? output.text.trim() : "";
  if (!text || text.length > INPUT_LIMIT) throw new InputError("I could not get a short, clear transcript. Send text or use /log.");
  return text;
}

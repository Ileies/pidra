// Shared manifest and MP3 rendering: no account lookup, cache, database or provider configuration.
import { chunkText, estimateDurationMs, mp3DurationMs, type Chapter, type Segment } from "./chapters";

/** Keep existing provider input sizing and playback behavior. */
const MAX_REQUEST_CHARS = 3500;
const SPEAK_CONCURRENCY = 3;

export interface ManifestChapter {
  key: string;
  section: string;
  title: string;
  words: number;
  segments: Segment[];
  /** Exact once the chapter has been spoken, an estimate before. */
  durationMs: number;
  cached: boolean;
}

export type SpokenAudio = { audio: Buffer; durationMs: number };

export function manifestFor(
  voice: string, chapters: Chapter[], cached: ReadonlyMap<string, number>,
): { voice: string; chapters: ManifestChapter[] } {
  return {
    voice,
    chapters: chapters.map((chapter) => ({
      key: chapter.key,
      section: chapter.section,
      title: chapter.title,
      words: chapter.words,
      segments: chapter.segments,
      durationMs: cached.get(chapter.key) ?? estimateDurationMs(chapter.text),
      cached: cached.has(chapter.key),
    })),
  };
}

/** Generates speech outside any database transaction. Each MP3 chunk starts on a frame boundary. */
export async function renderSpeech(text: string, speak: (chunk: string) => Promise<Buffer>): Promise<SpokenAudio> {
  const chunks = chunkText(text, MAX_REQUEST_CHARS);
  const parts: Buffer[] = [];
  for (let start = 0; start < chunks.length; start += SPEAK_CONCURRENCY) {
    parts.push(...await Promise.all(chunks.slice(start, start + SPEAK_CONCURRENCY).map((chunk) => speak(chunk))));
  }
  const audio = Buffer.concat(parts);
  return { audio, durationMs: mp3DurationMs(audio) };
}

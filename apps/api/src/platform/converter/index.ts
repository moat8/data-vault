/**
 * Output changes ship version invalidation in the same PR. Opt-in OCR's schema migration and
 * OcrRevisionService defer that invalidation until an admitted read with OCR enabled, so a deploy
 * while OCR is off cannot consume the one retry historical files need when it is later enabled.
 */
import { binaryFormats as formats } from "../file-content/formats.js";
import { connect } from "node:net";
import { performance } from "node:perf_hooks";
import type { MetricsService } from "../metrics/metrics.service.js";

export type ConverterShape = "document" | "book";
export type ConvertedArtifact = { key: string; title: string; ext: "md" | "csv"; text: string };
export type Converted = { kind: "converted"; artifacts: readonly ConvertedArtifact[] };
export type RefusalReason = "no_text" | "encrypted" | "malformed" | "unsupported_content" | "input_too_large" | "output_too_large" | "timeout" | "crashed";
export type Refused = { kind: "refused"; reason: RefusalReason };
export interface Converter {
  readonly ocrEnabled?: boolean;
  convert(input: { bytes: Uint8Array; mime?: string; name: string }): Promise<Converted | Refused>;
}
export type ConverterUnavailableCause = "no_socket" | "deadline" | "reset";
export class ConverterUnavailable extends Error {
  constructor(override readonly cause: ConverterUnavailableCause) { super(`Converter unavailable: ${cause}`); }
}
export class ConverterRefused extends Error {
  constructor(readonly reason: RefusalReason) { super(`converter: ${reason}`); }
}
const imageFormats: typeof formats = [
  { mime: "image/png", extension: "png", shape: "document", code: 10 },
  { mime: "image/jpeg", extension: "jpg", shape: "document", code: 11 },
  { mime: "image/jpeg", extension: "jpeg", shape: "document", code: 11 },
];
function formatOf(hint: { mime?: string; name: string }, ocr = false) {
  const accepted = ocr ? [...formats, ...imageFormats] : formats;
  return hint.mime && hint.mime !== "application/octet-stream"
    ? accepted.find((format) => format.mime === hint.mime)
    : accepted.find((format) => hint.name.toLowerCase().endsWith(`.${format.extension}`));
}
export function converterAccepts(hint: { mime?: string; name: string }, options: { ocr?: boolean } = {}): ConverterShape | undefined {
  return formatOf(hint, options.ocr)?.shape;
}
const reasons: readonly RefusalReason[] = ["no_text", "encrypted", "malformed", "unsupported_content", "input_too_large", "output_too_large", "timeout", "crashed"];
const MAX_TEXT = 64 * 1024 * 1024;
// The bounded text plus the largest allowed keys/titles and their length/ext/text headers.
const MAX_FRAME = MAX_TEXT + 7 + 1024 * (2 * 1024 + 9);
const crashed: Refused = { kind: "refused", reason: "crashed" };
type WireAnswer = Converted | Refused | { kind: "ocr_required" };
function answerOf(frame: Buffer, shape: ConverterShape, ocrProbe = false): WireAnswer {
  try {
    let offset = 0;
    const take = (length: number): Buffer => {
      if (offset + length > frame.length) throw new Error("Truncated frame");
      const bytes = frame.subarray(offset, offset + length); offset += length; return bytes;
    };
    const u8 = () => take(1).readUInt8();
    const u16 = () => take(2).readUInt16BE();
    const u32 = () => take(4).readUInt32BE();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    if (!take(4).equals(Buffer.from("M8CV"))) return crashed;
    const status = u8();
    if (status === 1) {
      const code = u8();
      if (code === 9 && ocrProbe && offset === frame.length) return { kind: "ocr_required" };
      const reason = reasons[code - 1];
      return reason && offset === frame.length ? { kind: "refused", reason } : crashed;
    }
    if (status !== 0) return crashed;
    const count = u16();
    if (!count || count > 1024 || (shape === "document" && count !== 1)) return crashed;
    const artifacts: ConvertedArtifact[] = [];
    const keys = new Set<string>();
    let total = 0;
    for (let index = 0; index < count; index++) {
      const keyLength = u16();
      if (keyLength > 1024) return crashed;
      const key = decoder.decode(take(keyLength));
      if (keys.has(key) || (shape === "document" && key !== "")) return crashed;
      keys.add(key);
      const titleLength = u16();
      if (titleLength > 1024) return crashed;
      const title = decoder.decode(take(titleLength));
      if (shape === "document" && title !== "") return crashed;
      const ext = u8();
      if (ext !== 1 && ext !== 2) return crashed;
      const textLength = u32(); total += textLength;
      if (total > MAX_TEXT) return crashed;
      artifacts.push({ key, title, ext: ext === 1 ? "md" : "csv", text: decoder.decode(take(textLength)) });
    }
    return offset === frame.length ? { kind: "converted", artifacts } : crashed;
  } catch { return crashed; }
}
export function socketConverter(opts: { socketPath: string; ocrSocketPath?: string; metrics: Pick<MetricsService, "converterCall" | "converterUnavailable"> }): Converter {
  if (opts.ocrSocketPath !== undefined && opts.ocrSocketPath === opts.socketPath) throw new Error("OCR requires a separate Converter socket");
  const ocrEnabled = Boolean(opts.ocrSocketPath);
  return {
    ocrEnabled,
    async convert(input) {
      const started = performance.now();
      let outcome: RefusalReason | "converted" | "unavailable" = "unavailable";
      try {
        const format = formatOf(input, ocrEnabled);
        const name = Buffer.from(input.name);
        let result: Converted | Refused;
        if (input.bytes.byteLength > 32 * 1024 * 1024) result = { kind: "refused", reason: "input_too_large" };
        else if (!format) result = { kind: "refused", reason: "unsupported_content" };
        else if (name.length > 1024) result = { kind: "refused", reason: "malformed" };
        else {
          const exchange = async (socketPath: string, code: number, ocrProbe = false): Promise<WireAnswer> => {
            const header = Buffer.alloc(8 + name.length + 4);
            header.write("M8CV"); header.writeUInt8(1, 4); header.writeUInt8(code, 5);
            header.writeUInt16BE(name.length, 6); name.copy(header, 8);
            header.writeUInt32BE(input.bytes.byteLength, 8 + name.length);
            return new Promise<WireAnswer>((resolve, reject) => {
              const socket = connect(socketPath);
              const chunks: Buffer[] = [];
              let size = 0;
              let settled = false;
              const finish = (value: WireAnswer | ConverterUnavailable) => {
                if (settled) return;
                settled = true; clearTimeout(timer); socket.destroy();
                if (value instanceof ConverterUnavailable) reject(value); else resolve(value);
              };
              // One wall clock across probe, queue wait and OCR; trickled bytes cannot extend it.
              const timer = setTimeout(() => finish(new ConverterUnavailable("deadline")), Math.max(1, 120_000 - (performance.now() - started)));
              socket.once("connect", () => { socket.write(header); socket.write(input.bytes); });
              socket.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_FRAME) finish(crashed); else chunks.push(chunk);
              });
              socket.once("end", () => finish(size < 5 ? new ConverterUnavailable("reset") : answerOf(Buffer.concat(chunks, size), format.shape, ocrProbe)));
              socket.once("error", (error: NodeJS.ErrnoException) => finish(
                size >= 5 ? crashed : new ConverterUnavailable(["ENOENT", "ECONNREFUSED", "EAGAIN"].includes(error.code ?? "") ? "no_socket" : "reset"),
              ));
              socket.once("close", () => finish(size < 5 ? new ConverterUnavailable("reset") : crashed));
            });
          };
          const pdfProbe = ocrEnabled && format.code === 1;
          const first = await exchange(format.code >= 10 ? opts.ocrSocketPath! : opts.socketPath, pdfProbe ? 9 : format.code, pdfProbe);
          if (first.kind === "ocr_required") {
            const ocr = await exchange(opts.ocrSocketPath!, format.code);
            result = ocr.kind === "ocr_required" ? crashed : ocr;
          } else result = first;
        }
        outcome = result.kind === "converted" ? "converted" : result.reason;
        return result;
      } catch (error) {
        if (error instanceof ConverterUnavailable) opts.metrics.converterUnavailable(error.cause);
        throw error;
      } finally { opts.metrics.converterCall(outcome, (performance.now() - started) / 1000); }
    },
  };
}

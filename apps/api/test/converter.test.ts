import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { converterAccepts, ConverterUnavailable, socketConverter } from "../src/platform/converter/index.js";

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return { ...net, connect: vi.fn(net.connect) };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.clearAllMocks(); for (const close of cleanup.splice(0)) await close(); });
async function server(onRequest: (socket: Socket, request: Buffer) => void): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "m8cv-"));
  const path = join(dir, "c.sock");
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 8) return;
      const offset = 8 + bytes.readUInt16BE(6);
      if (bytes.length >= offset + 4 && bytes.length >= offset + 4 + bytes.readUInt32BE(offset)) onRequest(socket, bytes);
    });
  });
  await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(path, resolve); });
  cleanup.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => listener.close(() => resolve())); await rm(dir, { recursive: true }); });
  return path;
}
const metrics = { converterCall: vi.fn(), converterUnavailable: vi.fn() };
it("sends the specified request and accepts a fragmented document answer", async () => {
  const path = await server((socket, request) => {
    expect(request.toString("hex")).toBe("4d38435601010005612e70646600000003616263");
    socket.write(Buffer.from("4d3843", "hex"));
    socket.end(Buffer.from("5600000100000000010000000568656c6c6f", "hex"));
  });
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: Buffer.from("abc") })).toEqual({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "hello" }] });
});

it.each([
  ["application/pdf", "x", "document"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "x", "document"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "x", "document"],
  ["application/vnd.oasis.opendocument.text", "x", "document"],
  ["application/vnd.oasis.opendocument.presentation", "x", "document"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "x", "book"],
  ["application/vnd.ms-excel", "x", "book"],
  ["application/vnd.oasis.opendocument.spreadsheet", "x", "book"],
  [undefined, "a.PDF", "document"], ["application/octet-stream", "a.XLSX", "book"],
  ["text/plain", "a.pdf", undefined], [undefined, "a.docm", undefined],
  [undefined, "a.xlsm", undefined], [undefined, "a.pptm", undefined],
])("accepts only the hint table: %s %s", (mime, name, expected) => {
  expect(converterAccepts({ mime, name })).toBe(expected);
});
it("refuses oversized input without opening a socket", async () => {
  expect(await socketConverter({ socketPath: "/missing", metrics }).convert({ name: "a.pdf", bytes: new Uint8Array(32 * 1024 * 1024 + 1) })).toEqual({ kind: "refused", reason: "input_too_large" });
});
it("classifies a missing socket as infrastructure and records its cause", async () => {
  await expect(socketConverter({ socketPath: "/missing/converter.sock", metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).rejects.toMatchObject({ cause: "no_socket" });
  expect(metrics.converterUnavailable).toHaveBeenCalledWith("no_socket");
});

function converted(artifacts: { key: Uint8Array; title: Uint8Array; ext: number; text: Uint8Array }[], count = artifacts.length): Buffer {
  const header = Buffer.from("4d384356000000", "hex"); header.writeUInt16BE(count, 5);
  return Buffer.concat([header, ...artifacts.flatMap(({ key, title, ext, text }) => {
    const keyHeader = Buffer.alloc(2); keyHeader.writeUInt16BE(key.byteLength);
    const titleHeader = Buffer.alloc(2); titleHeader.writeUInt16BE(title.byteLength);
    const textHeader = Buffer.alloc(5); textHeader.writeUInt8(ext); textHeader.writeUInt32BE(text.byteLength, 1);
    return [keyHeader, Buffer.from(key), titleHeader, Buffer.from(title), textHeader, Buffer.from(text)];
  })]);
}
const artifact = (key = "", text = "hello", ext = 1, title = key) => ({ key: Buffer.from(key), title: Buffer.from(title), text: Buffer.from(text), ext });
it.each(["no_text", "encrypted", "malformed", "unsupported_content", "input_too_large", "output_too_large", "timeout", "crashed"])("preserves refusal %s", async (reason) => {
  const code = ["no_text", "encrypted", "malformed", "unsupported_content", "input_too_large", "output_too_large", "timeout", "crashed"].indexOf(reason) + 1;
  const path = await server((socket) => socket.end(Buffer.from([77, 56, 67, 86, 1, code])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason });
});
it("accepts distinct sheet keys and empty CSV artifacts", async () => {
  const path = await server((socket) => socket.end(converted([artifact("2", "", 2), artifact("10", "a,b\r\n", 2)])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "converted", artifacts: [{ key: "2", title: "2", ext: "csv", text: "" }, { key: "10", title: "10", ext: "csv", text: "a,b\r\n" }] });
});
it.each([
  ["bad magic", Buffer.from("004d384300", "hex"), "a.pdf"],
  ["unknown status", Buffer.from("4d38435602", "hex"), "a.pdf"],
  ["unknown reason", Buffer.from("4d3843560109", "hex"), "a.pdf"],
  ["truncated refusal", Buffer.from("4d38435601", "hex"), "a.pdf"],
  ["trailing refusal bytes", Buffer.from("4d384356010100", "hex"), "a.pdf"],
  ["no artifacts", converted([]), "a.pdf"],
  ["too many artifacts", converted([], 1025), "a.xlsx"],
  ["multiple document artifacts", converted([artifact(), artifact()]), "a.pdf"],
  ["document key", converted([artifact("x")]), "a.pdf"],
  ["duplicate sheet keys", converted([artifact("a"), artifact("a")]), "a.xlsx"],
  ["key length", converted([artifact("a".repeat(1025))]), "a.xlsx"],
  ["invalid key UTF-8", converted([{ ...artifact(), key: Buffer.from([255]) }]), "a.xlsx"],
  ["invalid text UTF-8", converted([{ ...artifact(), text: Buffer.from([255]) }]), "a.pdf"],
  ["unknown ext", converted([artifact("", "hello", 3)]), "a.pdf"],
  ["truncated artifact", converted([artifact()]).subarray(0, 12), "a.pdf"],
  ["trailing artifact bytes", Buffer.concat([converted([artifact()]), Buffer.from([0])]), "a.pdf"],
  ["declared text exceeds ceiling", Buffer.from("4d384356000001000000000104000001", "hex"), "a.pdf"],
])("refuses a hostile answer: %s", async (_, answer, name) => {
  const path = await server((socket) => socket.end(answer));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name, bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it.each([0, 4])("reset before status (%i bytes) stays infrastructure", async (size) => {
  const path = await server((socket) => socket.end(Buffer.from("M8CV").subarray(0, size)));
  await expect(socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).rejects.toBeInstanceOf(ConverterUnavailable);
  expect(metrics.converterUnavailable).toHaveBeenCalledWith("reset");
});
it("enforces a 120 second wall clock even while bytes arrive", async () => {
  let connected!: () => void;
  const accepted = new Promise<void>((resolve) => { connected = resolve; });
  const path = await server((socket) => { socket.write("M"); connected(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  const rejected = expect(pending).rejects.toMatchObject({ cause: "deadline" });
  await accepted;
  await vi.advanceTimersByTimeAsync(119_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(metrics.converterUnavailable).toHaveBeenCalledWith("deadline");
});
it.each([["pdf", 1], ["docx", 2], ["pptx", 3], ["xlsx", 4], ["xls", 5], ["odt", 6], ["ods", 7], ["odp", 8]])("sends format code for %s and UTF-8 name lengths", async (extension, code) => {
  const path = await server((socket, request) => {
    expect(request.subarray(0, 6).toString("hex")).toBe(`4d38435601${code.toString(16).padStart(2, "0")}`);
    expect(request.readUInt16BE(6)).toBe(Buffer.byteLength(`é.${extension}`));
    expect(request.subarray(8, -4).toString()).toBe(`é.${extension}`);
    socket.end(Buffer.from("4d3843560101", "hex"));
  });
  await socketConverter({ socketPath: path, metrics }).convert({ name: `é.${extension}`, bytes: new Uint8Array() });
});
it("counts total text across sheets, rather than applying the cap per artifact", async () => {
  const path = await server((socket) => socket.end(converted([
    { ...artifact("1", "", 2), text: new Uint8Array(32 * 1024 * 1024) },
    { ...artifact("2", "", 2), text: new Uint8Array(32 * 1024 * 1024 + 1) },
  ])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it("stops an answer stream above the text plus frame overhead ceiling", async () => {
  const path = await server((socket) => socket.end(Buffer.alloc(67 * 1024 * 1024)));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it.each(["a.doc", "a.docm", "a.xlsm", "a.pptm"])("refuses unsupported name %s without connecting", async (name) => {
  expect(await socketConverter({ socketPath: "/missing", metrics }).convert({ name, bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "unsupported_content" });
});
it("bounds UTF-8 request names to 1024 bytes without connecting", async () => {
  expect(await socketConverter({ socketPath: "/missing", metrics }).convert({ name: `${"é".repeat(511)}.pdf`, bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "malformed" });
});

it("refuses a document key containing a BOM instead of treating it as empty", async () => {
  const path = await server((socket) => socket.end(converted([artifact("\uFEFF")])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it("preserves BOM characters in sheet keys and text", async () => {
  const path = await server((socket) => socket.end(converted([artifact("\uFEFFkey", "\uFEFFtext", 2)])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "converted", artifacts: [{ key: "\uFEFFkey", title: "\uFEFFkey", ext: "csv", text: "\uFEFFtext" }] });
});
it("classifies ECONNREFUSED from a real stale socket as no_socket", async () => {
  const dir = await mkdtemp(join(tmpdir(), "m8cv-stale-"));
  const path = join(dir, "c.sock");
  cleanup.push(() => rm(dir, { recursive: true }));
  // Exit without libuv's server.close cleanup, leaving a real socket inode with no listener.
  execFileSync(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", path]);
  expect((await stat(path)).isSocket()).toBe(true);
  await expect(new Promise<void>((resolve, reject) => {
    const socket = connect(path);
    socket.once("error", reject);
    socket.once("connect", () => { socket.destroy(); resolve(); });
  })).rejects.toMatchObject({ code: "ECONNREFUSED" });
  await expect(socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).rejects.toMatchObject({ cause: "no_socket" });
  expect(metrics.converterUnavailable).toHaveBeenCalledWith("no_socket");
});
it("classifies an EAGAIN connect failure (full backlog) as no_socket", async () => {
  // The kernel's backlog overflow errno differs by OS; inject its documented connect error.
  vi.mocked(connect).mockImplementationOnce(() => {
    const socket = new Socket();
    queueMicrotask(() => socket.emit("error", Object.assign(new Error("backlog full"), { code: "EAGAIN" })));
    return socket;
  });
  await expect(socketConverter({ socketPath: "/unused", metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).rejects.toMatchObject({ cause: "no_socket" });
  expect(metrics.converterUnavailable).toHaveBeenCalledWith("no_socket");
});

it("preserves the stable sheet key while a sheet title changes on rename", async () => {
  let title = "Old sheet";
  const path = await server((socket) => socket.end(converted([artifact("7", "a,b\r\n", 2, title)])));
  const converter = socketConverter({ socketPath: path, metrics });
  expect(await converter.convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "converted", artifacts: [{ key: "7", title: "Old sheet", ext: "csv", text: "a,b\r\n" }] });
  title = "Renamed sheet";
  expect(await converter.convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "converted", artifacts: [{ key: "7", title: "Renamed sheet", ext: "csv", text: "a,b\r\n" }] });
});
it("refuses a title whose UTF-8 byte length exceeds 1024", async () => {
  const path = await server((socket) => socket.end(converted([artifact("7", "text", 2, "é".repeat(513))])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it("refuses a document with a nonempty title", async () => {
  const path = await server((socket) => socket.end(converted([artifact("", "text", 1, "Unexpected title")])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.pdf", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});

it("refuses a title with invalid UTF-8", async () => {
  const path = await server((socket) => socket.end(converted([{ ...artifact("7", "text", 2), title: Buffer.from([255]) }])));
  expect(await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() })).toEqual({ kind: "refused", reason: "crashed" });
});
it("allows a 1024-byte UTF-8 title without charging its bytes to the text ceiling", async () => {
  const title = "é".repeat(512);
  const path = await server((socket) => socket.end(converted([{ ...artifact("7", "", 2, title), text: Buffer.alloc(64 * 1024 * 1024, 65) }])));
  const result = await socketConverter({ socketPath: path, metrics }).convert({ name: "a.xlsx", bytes: new Uint8Array() });
  expect(result.kind).toBe("converted");
  if (result.kind === "converted") {
    expect(result.artifacts[0]?.title).toBe(title);
    expect(result.artifacts[0]?.text.length).toBe(64 * 1024 * 1024);
  }
});

it("refuses an OCR socket that is the Converter socket", () => {
  expect(() => socketConverter({ socketPath: "/s.sock", ocrSocketPath: "/s.sock", metrics })).toThrow("OCR requires a separate Converter socket");
});

it("a Converter with no OCR socket is built", () => {
  expect(socketConverter({ socketPath: "/s.sock", metrics }).ocrEnabled).toBe(false);
});

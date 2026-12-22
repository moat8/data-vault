import { describe, expect, it } from "vitest";
import { GraphReadRefused, classifyGraphError } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { foldersToRead, folderPaths, hasDamagedFolder, OutlookSelectionGone, type WireFolder } from "../src/modules/ingestion/sources/outlook-mail/folders.js";

const f = (id: string, displayName: string, parentFolderId?: string, childFolderCount = 0): WireFolder => ({ id, displayName, parentFolderId, childFolderCount });
const search: WireFolder = { id: "s1", displayName: "Big mails", parentFolderId: "inbox", childFolderCount: 0, "@odata.type": "#microsoft.graph.mailSearchFolder" };
const tree: WireFolder[] = [f("root", "Top", undefined, 2), f("inbox", "Inbox", "root", 1), f("clients", "Clients", "inbox"), f("archive", "Archive", "root"), search];
const read = (excluded: string[] = [], selection: string[] = [], wire = tree) => foldersToRead(wire, new Set(excluded), selection);

describe("Outlook Mail folders [outlook-connector spec §3, plan Task 5]", () => {
  it("reads nested folders and names them by path", () => {
    expect(read().map((x) => [x.id, x.path])).toEqual([["root", "Top"], ["inbox", "Top/Inbox"], ["clients", "Top/Inbox/Clients"], ["archive", "Top/Archive"]]);
    expect(folderPaths(tree).get("clients")).toBe("Top/Inbox/Clients");
    expect(folderPaths(tree).get("nope")).toBeUndefined();
  });

  it("drops search folders and everything under an excluded folder", () => {
    expect(read(["inbox"]).map((x) => x.id)).toEqual(["root", "archive"]);
    expect(read().map((x) => x.id)).not.toContain("s1");
  });

  it("a picked folder brings its descendants and nothing else", () => {
    expect(read([], ["inbox"]).map((x) => x.id)).toEqual(["inbox", "clients"]);
  });

  it("one picked id gone, the other stays", () => {
    expect(read([], ["gone", "archive"]).map((x) => x.id)).toEqual(["archive"]);
  });

  it("⚠ every picked id gone throws OutlookSelectionGone", () => {
    expect(() => read([], ["gone", "gone2"])).toThrow(OutlookSelectionGone);
  });

  it("OutlookSelectionGone is classified as a refused read", () => {
    const why = "none of the picked mail folders exists any more";
    expect(new OutlookSelectionGone(why)).toBeInstanceOf(GraphReadRefused);
    expect(classifyGraphError(new OutlookSelectionGone(why))).toEqual(classifyGraphError(new GraphReadRefused(why)));
  });

  it("an empty tree with an empty pick is an empty list", () => {
    expect(read([], [], [])).toEqual([]);
    expect(hasDamagedFolder([])).toBe(false);
  });

  it("a picked folder under an excluded one is not read", () => {
    expect(read(["inbox"], ["clients"])).toEqual([]);
  });

  it("⚠ an entry without a string id or displayName is left out and hasDamagedFolder says so; a nameless search folder does not count", () => {
    const damaged = [...tree, { displayName: "No id", childFolderCount: 0 }, { id: "x", childFolderCount: 0 }, { id: 5, displayName: "Num", childFolderCount: 0 }];
    expect(read([], [], damaged).map((x) => x.id)).toEqual(["root", "inbox", "clients", "archive"]);
    expect(hasDamagedFolder(damaged)).toBe(true);
    expect(hasDamagedFolder(tree)).toBe(false);
    expect(hasDamagedFolder([{ "@odata.type": "#microsoft.graph.mailSearchFolder", childFolderCount: 0 }])).toBe(false);
  });

  it.each([undefined, null, "2", 1.5, -1, Number.NaN])("⚠ an entry whose childFolderCount is %s makes hasDamagedFolder true; the folder itself is still read", (childFolderCount) => {
    const wire = [f("a", "A"), { id: "b", displayName: "B", childFolderCount }];
    expect(hasDamagedFolder(wire)).toBe(true);
    expect(read([], [], wire).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("⚠ a child of a damaged excluded folder is not read", () => {
    const wire = [f("root", "Top"), { id: "del", parentFolderId: "root", childFolderCount: 1 }, f("sub", "Sub", "del"), f("deep", "Deep", "sub")];
    expect(read(["del"], [], wire).map((x) => x.id)).toEqual(["root"]);
    expect(hasDamagedFolder(wire)).toBe(true);
  });

  it("⚠ a damaged picked folder is not gone and its children are read", () => {
    const wire = [f("root", "Top"), { id: "p", parentFolderId: "root", childFolderCount: 1 }, f("sub", "Sub", "p"), f("other", "Other", "root")];
    expect(read([], ["p"], wire).map((x) => x.id)).toEqual(["sub"]);
  });

  it("⚠ a null entry is damaged, not a crash", () => {
    const wire = [f("a", "A"), null, "x"] as unknown as WireFolder[];
    expect(hasDamagedFolder(wire)).toBe(true);
    expect(read([], [], wire).map((x) => x.id)).toEqual(["a"]);
  });

  it("⚠ a child two damaged levels under an excluded folder is not read", () => {
    const wire = [f("root", "Top"), { id: "del", parentFolderId: "root", childFolderCount: 1 }, { id: "mid", parentFolderId: "del", childFolderCount: 1 }, f("sub", "Sub", "mid")];
    expect(read(["del"], [], wire).map((x) => x.id)).toEqual(["root"]);
  });

  it("⚠ a pick two damaged levels up still brings the readable child", () => {
    const wire = [f("root", "Top"), { id: "p", parentFolderId: "root", childFolderCount: 1 }, { id: "mid", parentFolderId: "p", childFolderCount: 1 }, f("sub", "Sub", "mid"), f("other", "Other", "root")];
    expect(read([], ["p"], wire).map((x) => x.id)).toEqual(["sub"]);
  });
});

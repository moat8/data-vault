import type { FakeGraph, FakeGraphAnswer, FakeGraphRequest } from "./fake-graph.js";

/**
 * **Outlook mail on the fake Graph**. Mounted on the core with `graph.use`.
 *
 * Folders are a tree under `msgfolderroot`: `GET /me/mailFolders` names its direct children, `childFolders` the
 * rest. A hidden folder is named by neither listing and still answers by id or by well-known name — so
 * does `recoverableitemsdeletions`, outside the visible tree. A search folder carries `@odata.type`
 * `#microsoft.graph.mailSearchFolder`. Every mailbox starts with the well-known folders in `WELL_KNOWN_FOLDER`.
 *
 * ## Provenance and limits
 *
 * - A message's immutable id is served only on a request whose `Prefer` asks `IdType="ImmutableId"`; without it the
 *   id is a REST id naming the folder, which a move changes. Folder ids never change (§3: containers).
 * - The body is text only when `Prefer` asks `outlook.body-content-type="text"`, HTML otherwise.
 * - `move` keeps the id and the `changeKey`: whether a move changes `changeKey` is not documented.
 * - Default page sizes: folders and messages 10 (§1.3, §1.6); the attachments' default is not documented, 10 here.
 * - `$select` keeps the named fields and every `@odata.*` annotation.
 * - `hasAttachments` does not count inline attachments. `childFolderCount` counts the children a listing
 *   names; whether the real one counts hidden children is not documented.
 * - `unlist` makes a folder's listing pass one message over — offset paging's skip; `beforePage` hooks shift
 *   pages for real, since every listing is computed when its page is cut.
 */

const MSGFOLDERROOT = "fld-msgfolderroot";

/** The ids of the folders every fake mailbox starts with, by well-known name. */
export const WELL_KNOWN_FOLDER = {
  inbox: "fld-inbox",
  sentitems: "fld-sentitems",
  deleteditems: "fld-deleteditems",
  junkemail: "fld-junkemail",
  drafts: "fld-drafts",
  outbox: "fld-outbox",
  syncissues: "fld-syncissues",
  conflicts: "fld-conflicts",
  recoverableitemsdeletions: "fld-recoverableitemsdeletions",
} as const;

const SEARCH_FOLDER_TYPE = "#microsoft.graph.mailSearchFolder";
const DEFAULT_PAGE = 10;
const NOT_FOUND: FakeGraphAnswer = { status: 404, body: { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } } };

export interface FakeFolder {
  readonly id: string;
  displayName: string;
  /** Set it to move the folder. */
  parentFolderId: string;
  readonly wellKnownName?: string;
  readonly hidden?: boolean;
  readonly search?: boolean;
  /** Served over the computed entry; a key set to `undefined` is left out. */
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface FakeAttachment {
  readonly name: string;
  readonly contentType: string | null;
  readonly size: number;
  readonly isInline: boolean;
}

export interface FakeMessage {
  readonly id: string;
  folderId: string;
  changeKey: string;
  readonly subject: string;
  readonly text: string;
  readonly receivedDateTime: string;
  readonly attachments: readonly FakeAttachment[];
  /** Served over the computed message; a key set to `undefined` is left out. */
  readonly raw?: Readonly<Record<string, unknown>>;
  unlisted?: boolean;
}

type NewFolder = Pick<FakeFolder, "id" | "displayName"> & Partial<Omit<FakeFolder, "id" | "displayName">>;
type NewMessage = Pick<FakeMessage, "id" | "folderId"> & Partial<Omit<FakeMessage, "id" | "folderId">>;

export const prefers = (request: FakeGraphRequest, what: string): boolean => (request.headers.prefer ?? "").includes(what);

export function select(wire: Record<string, unknown>, request: FakeGraphRequest): Record<string, unknown> {
  const fields = request.query.get("$select");
  if (fields === null) return wire;
  const wanted = new Set(fields.split(","));
  return Object.fromEntries(Object.entries(wire).filter(([key]) => wanted.has(key) || key.startsWith("@odata.")));
}

/** `FakeGraph.page` cuts after its `beforePage` hooks ran: a view computed at the cut lets a hook's change show on that page. */
function computedAtTheCut<T>(compute: () => T[]): readonly T[] {
  return new Proxy([] as T[], {
    get: (_target, key) => {
      const now = compute();
      const value: unknown = Reflect.get(now, key);
      return typeof value === "function" ? value.bind(now) : value;
    },
  });
}

export class FakeMail {
  private readonly folders = new Map<string, FakeFolder>();
  private readonly messages = new Map<string, FakeMessage>();

  constructor(private readonly graph: FakeGraph) {
    const roots = [["inbox", "Inbox"], ["sentitems", "Sent Items"], ["deleteditems", "Deleted Items"], ["junkemail", "Junk Email"], ["drafts", "Drafts"], ["outbox", "Outbox"], ["syncissues", "Sync Issues"]] as const;
    for (const [name, displayName] of roots) this.addFolder({ id: WELL_KNOWN_FOLDER[name], displayName, wellKnownName: name });
    this.addFolder({ id: WELL_KNOWN_FOLDER.conflicts, displayName: "Conflicts", parentFolderId: WELL_KNOWN_FOLDER.syncissues, wellKnownName: "conflicts" });
    // Its parent is the Recoverable Items root, which no listing names.
    this.addFolder({ id: WELL_KNOWN_FOLDER.recoverableitemsdeletions, displayName: "Deletions", parentFolderId: "fld-recoverableitemsroot", wellKnownName: "recoverableitemsdeletions", hidden: true });
    graph.use((request) => this.answer(request));
  }

  addFolder(folder: NewFolder): FakeFolder {
    const added: FakeFolder = { parentFolderId: MSGFOLDERROOT, ...folder };
    this.folders.set(added.id, added);
    return added;
  }

  removeFolder(id: string): void {
    this.folders.delete(id);
  }

  folder(id: string): FakeFolder {
    const found = this.folders.get(id);
    if (found === undefined) throw new Error(`the fake mailbox has no folder ${id}`);
    return found;
  }

  /** The folders a listing of `parentId` names, in its order. */
  children(parentId: string = MSGFOLDERROOT): readonly FakeFolder[] {
    return [...this.folders.values()].filter((folder) => folder.parentFolderId === parentId && folder.hidden !== true);
  }

  addMessage(message: NewMessage): FakeMessage {
    const added: FakeMessage = {
      changeKey: `ck-${message.id}`,
      subject: `Subject ${message.id}`,
      text: `Body of ${message.id}`,
      receivedDateTime: "2026-11-03T09:14:07Z",
      attachments: [],
      ...message,
    };
    this.messages.set(added.id, added);
    return added;
  }

  message(id: string): FakeMessage {
    const found = this.messages.get(id);
    if (found === undefined) throw new Error(`the fake mailbox has no message ${id}`);
    return found;
  }

  move(id: string, folderId: string): void {
    this.message(id).folderId = folderId;
  }

  remove(id: string): void {
    this.messages.delete(id);
  }

  /** The folder's listing passes this message over; it still answers by id. */
  unlist(id: string): void {
    this.message(id).unlisted = true;
  }

  private answer(request: FakeGraphRequest): FakeGraphAnswer | undefined {
    if (request.method !== "GET") return undefined;
    const match = /^\/v1\.0\/me\/(mailFolders|messages)(?:\/([^/]+))?(?:\/(childFolders|messages|attachments))?$/.exec(request.path);
    if (match === null) return undefined;
    const [, collection, encoded, child] = match;
    const id = encoded === undefined ? undefined : decodeURIComponent(encoded);
    return collection === "mailFolders" ? this.folderRoute(request, id, child) : this.messageRoute(request, id, child);
  }

  private folderRoute(request: FakeGraphRequest, id: string | undefined, child: string | undefined): FakeGraphAnswer | undefined {
    if (id === undefined) return this.listing(request, () => this.children().map((f) => this.folderWire(f)));
    const folder = this.folders.get(id) ?? [...this.folders.values()].find((f) => f.wellKnownName === id);
    if (folder === undefined) return NOT_FOUND;
    if (child === undefined) return { status: 200, body: select(this.folderWire(folder), request) };
    if (child === "childFolders") return this.listing(request, () => this.children(folder.id).map((f) => this.folderWire(f)));
    if (child === "messages") {
      return this.listing(request, () => [...this.messages.values()].filter((m) => m.folderId === folder.id && m.unlisted !== true).map((m) => this.messageWire(m, request)));
    }
    return undefined;
  }

  private messageRoute(request: FakeGraphRequest, id: string | undefined, child: string | undefined): FakeGraphAnswer | undefined {
    if (id === undefined) return undefined;
    const message = this.messages.get(id);
    if (message === undefined) return NOT_FOUND;
    if (child === undefined) return { status: 200, body: select(this.messageWire(message, request), request) };
    if (child === "attachments") {
      return this.listing(request, () => message.attachments.map((a, n) => ({ "@odata.type": "#microsoft.graph.fileAttachment", id: `att-${n}`, ...a })));
    }
    return undefined;
  }

  private listing(request: FakeGraphRequest, all: () => Record<string, unknown>[]): FakeGraphAnswer {
    return this.graph.page(request, computedAtTheCut(() => all().map((wire) => select(wire, request))), DEFAULT_PAGE);
  }

  private folderWire(folder: FakeFolder): Record<string, unknown> {
    return {
      ...(folder.search === true ? { "@odata.type": SEARCH_FOLDER_TYPE } : {}),
      id: folder.id,
      displayName: folder.displayName,
      parentFolderId: folder.parentFolderId,
      childFolderCount: this.children(folder.id).length,
      ...folder.raw,
    };
  }

  private messageWire(message: FakeMessage, request: FakeGraphRequest): Record<string, unknown> {
    const person = { emailAddress: { name: "Ann Sender", address: "ann@contoso.test" } };
    return {
      "@odata.etag": `W/"${message.changeKey}"`,
      id: prefers(request, 'IdType="ImmutableId"') ? message.id : `rest-${message.folderId}-${message.id}`,
      changeKey: message.changeKey,
      subject: message.subject,
      from: person,
      sender: person,
      toRecipients: [{ emailAddress: { name: "Fake Graph User", address: "user@fake-graph.test" } }],
      ccRecipients: [],
      bccRecipients: [],
      replyTo: [],
      receivedDateTime: message.receivedDateTime,
      sentDateTime: message.receivedDateTime,
      conversationId: `conv-${message.id}`,
      internetMessageId: `<${message.id}@contoso.test>`,
      parentFolderId: message.folderId,
      hasAttachments: message.attachments.some((a) => !a.isInline),
      isDraft: false,
      webLink: `https://outlook.office365.com/owa/?ItemID=${encodeURIComponent(message.id)}`,
      body: prefers(request, 'outlook.body-content-type="text"')
        ? { contentType: "text", content: message.text }
        : { contentType: "html", content: `<html><body><p>${message.text}</p></body></html>` },
      ...message.raw,
    };
  }
}

export const fakeMail = (graph: FakeGraph): FakeMail => new FakeMail(graph);

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  type BrowseNodeWire,
  type ConnectionWire,
  NODE_SETTINGS_CONFIG_KEY,
  type NodeSettingEntryWire,
  type NodeSettingWire,
  nodeSettingEntrySchema,
} from "@moat8/contract";
import { copy } from "../copy.js";
import {
  browseQueryOptions,
  connectionConfigQueryOptions,
  useUpdateConnectionConfig,
} from "../dashboard/queries.js";
import { Button } from "../ui/Button.js";
import { Panel } from "../ui/Card.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { ChevronRightIcon, FolderIcon, ItemIcon } from "../ui/icons.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "./screens.module.css";

/**
 * **What to collect — a lazy tree over the Source's own contents**.
 *
 * ## It exists only after connecting, and that is a constraint rather than a flow decision
 *
 * `ConnectService.browse` demands `state === "active"` **and** a live Credential. Browsing before
 * consent is impossible, not merely awkward — which is why the connect screen asks for nothing and
 * this panel lives on `/sources/:id`. An empty selection means the whole corpus, so
 * a Connection that never comes here is collecting everything rather than nothing; *connected and
 * syncing nothing* is a state that reads as broken and is deliberately not reachable.
 *
 * ## Three things this panel must not do, and each of them is a rule with a reason
 *
 * 1. **Never drop a selected id it did not see.** A folder Drive no longer answers for is *kept and
 *    reported*: dropping it would mean a folder restored from the trash never comes
 *    back, and a person would have to notice they had lost something they never un-picked. So the
 *    working set starts as the whole of `config.selection`; unticking a folder removes only that
 *    folder and descendants whose ancestry this editor has learned.
 * 2. **Never send a partial document.** `PUT` and not `PATCH` — a merge into a `jsonb` bag whose
 *    shape the server does not know is an ambiguity nobody can resolve later, so the whole config
 *    goes back with the new `selection` in it and the plugin's own schema accepts or refuses it.
 * 3. **Never say the files are gone.** The write deletes nothing; it sets `force_full_next_read`,
 *    and the next *read* enumerates the narrowed selection while reconciliation removes what did not
 *    come back — and a read needs a computer to be running. The sentence therefore
 *    says *will go*, which is true while somebody is still looking at the screen.
 *
 * `selected_via_ancestor` is rendered ticked **and disabled**. Collapsing it into `selected` would
 * make an inherited node look unpickable for no stated reason; leaving it unticked would be worse,
 * because the file *is* being collected.
 *
 * ## A node's settings sit beside its checkbox
 *
 * A node may carry enum settings (PostgreSQL's sort column and direction). Each is a select; the
 * choices live in `config.node_settings`, a list of `{ node, key, value }` — never a map keyed by
 * node id, which the wire edge would rename — and go back in the same whole-document `PUT`. Rule 1
 * holds here too: entries for nodes this screen never showed are kept. A served value that is not
 * among the options is a choice the Source no longer offers, and it is shown as *gone* rather than
 * swapped for the first option (§17 C38).
 */
export function ChooseWhatToCollect({ sourceId }: { readonly sourceId: string }) {
  const config = useQuery(connectionConfigQueryOptions(sourceId));
  const view = config.data;

  if (view === undefined) {
    return config.isError ? (
      <Panel>
        <h2 className={styles.sectionTitle}>{copy.sourceDetail.chooseTitle}</h2>
        <ScreenFailure error={config.error} onRetry={() => void config.refetch()} />
      </Panel>
    ) : null;
  }

  // A Source with no tree of its own — `plugin.selection` is `null` and the route answers `404`.
  // Nothing is offered rather than an empty tree, which would read as *this account is empty*.
  if (!view.supports_browse) return null;

  // Keyed by the served document, so a refetch that genuinely changed the stored selection restarts
  // the editor rather than leaving a person editing a set that is no longer what is saved.
  return <Selection key={view.updated_at} sourceId={sourceId} view={view} />;
}

/** `config.selection`, defensively — the bag is the plugin's and this app parses none of its shape. */
function selectionIdsOf(config: Readonly<Record<string, unknown>>): readonly string[] {
  const declared = config["selection"];
  if (!Array.isArray(declared)) return [];
  return declared.filter((id): id is string => typeof id === "string");
}

/** Browsed ancestry only; guard cycles without interpreting opaque ids as paths. */
function* ancestorIdsOf(id: string, parents: ReadonlyMap<string, string | null>): Generator<string> {
  const visited = new Set([id]);
  let parent = parents.get(id);
  while (parent != null && !visited.has(parent)) {
    visited.add(parent);
    yield parent;
    parent = parents.get(parent);
  }
}

/** One map key per `(node, key)` pair. JSON, so no separator can collide with an id. */
function pairKeyOf(node: string, key: string): string {
  return JSON.stringify([node, key]);
}

/**
 * `config.node_settings`, defensively, one entry per `(node, key)` — the last wins, in the position
 * the pair first appeared, so a save writes the list back without duplicates and otherwise in order.
 */
function settingChoicesOf(config: Readonly<Record<string, unknown>>): ReadonlyMap<string, NodeSettingEntryWire> {
  const byPair = new Map<string, NodeSettingEntryWire>();
  const declared = config[NODE_SETTINGS_CONFIG_KEY];
  if (!Array.isArray(declared)) return byPair;
  for (const one of declared) {
    const entry = nodeSettingEntrySchema.safeParse(one);
    if (entry.success) byPair.set(pairKeyOf(entry.data.node, entry.data.key), entry.data);
  }
  return byPair;
}

function Selection({ sourceId, view }: { readonly sourceId: string; readonly view: ConnectionWire }) {
  const save = useUpdateConnectionConfig(sourceId);

  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(selectionIdsOf(view.config)));
  // Derived once, from what is stored: an empty selection opens on *Everything*, anything else on
  // *Only what I pick*. Switching modes after that never touches `selected` — it is the one thing a
  // mode switch must not destroy, so the tree shows the same ticks again if somebody switches back.
  const [mode, setMode] = useState<"everything" | "picked">(() => (selected.size === 0 ? "everything" : "picked"));
  const [settingChoices, setSettingChoices] = useState<ReadonlyMap<string, NodeSettingEntryWire>>(() => settingChoicesOf(view.config));
  const [unresolvable, setUnresolvable] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  // Remember browsed ancestry in the editor, not in a row that unmounts on collapse. No extra
  // provider reads: opaque ids only acquire a parent when that browse page actually arrives.
  const [parents, setParents] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const rememberChildren = useCallback((parent: string | null, nodes: readonly BrowseNodeWire[]) => {
    setParents((current) => {
      if (nodes.every((node) => current.has(node.id) && current.get(node.id) === parent)) return current;
      const next = new Map(current);
      for (const node of nodes) next.set(node.id, parent);
      return next;
    });
  }, []);
  const partial = useMemo(() => {
    const ancestors = new Set<string>();
    for (const id of selected) {
      for (const parent of ancestorIdsOf(id, parents)) ancestors.add(parent);
    }
    return ancestors;
  }, [parents, selected]);

  function chooseMode(next: "everything" | "picked") {
    setSaved(false);
    setMode(next);
  }

  function toggle(id: string) {
    setSaved(false);
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      else {
        // shortcut: unknown ancestry stays selected; revisit when browse can return parent chains.
        for (const child of current) {
          for (const parent of ancestorIdsOf(child, parents)) {
            if (parent === id) {
              next.delete(child);
              break;
            }
          }
        }
      }
      return next;
    });
  }

  function chooseSetting(node: string, key: string, value: string) {
    setSaved(false);
    setSettingChoices((current) => new Map(current).set(pairKeyOf(node, key), { node, key, value }));
  }

  function report(ids: readonly string[]) {
    if (ids.length === 0) return;
    setUnresolvable((current) => {
      const next = new Set(current);
      for (const id of ids) next.add(id);
      return next.size === current.size ? current : next;
    });
  }

  async function submit() {
    setFailure(null);
    setSaved(false);
    try {
      // **The whole document.** Everything the server gave us, with the new selection over the top —
      // including keys this screen has never heard of, which a partial write would silently lose.
      // `node_settings` only where there is something to say: a Source that serves no settings gets
      // back exactly the keys it served.
      const settings =
        settingChoices.size > 0 || NODE_SETTINGS_CONFIG_KEY in view.config
          ? { [NODE_SETTINGS_CONFIG_KEY]: [...settingChoices.values()] }
          : {};
      // *Everything* always writes an empty selection, regardless of what is still ticked in the
      // working set — the tree is not shown in this mode, and nothing a person cannot see should be
      // able to reach the server. The working set itself is untouched, so *Only what I pick* still
      // shows the same ticks if somebody switches back before saving.
      const selection = mode === "everything" ? [] : [...selected];
      const written = await save.mutateAsync({ config: { ...view.config, selection, ...settings } });
      // And
      // `selection_changed` is the one `sync_mode_reason` inside it. The other three describe why an
      // incremental read degraded, which is not this person's business and not this sentence.
      setSaved(written.connection.sync_mode_reason === "selection_changed");
    } catch (error) {
      setFailure(error);
    }
  }

  // Nothing ticked in *Only what I pick* would save as *everything* — the confusion this toggle
  // exists to remove. Save is disabled rather than letting that write happen silently.
  const nothingPicked = mode === "picked" && selected.size === 0;

  return (
    <Panel>
      <h2 className={styles.sectionTitle}>{copy.sourceDetail.chooseTitle}</h2>

      {/*
 * The mode is a choice, not a sentence read off an empty tree. Which one is
 *           checked is derived once from what is stored (above); switching here never touches
 *           `selected`, so the tree shows the same ticks again if somebody switches back.
 */}
      <label className={styles.choice}>
        <input
          type="radio"
          name="collect-mode"
          aria-label={copy.sourceDetail.chooseEverything}
          checked={mode === "everything"}
          onChange={() => chooseMode("everything")}
        />
        <span>
          <span className={styles.choiceLabel}>{copy.sourceDetail.chooseEverything}</span>
          <span className={styles.choiceHint}>{copy.sourceDetail.chooseEverythingHint}</span>
        </span>
      </label>

      <label className={styles.choice}>
        <input
          type="radio"
          name="collect-mode"
          aria-label={copy.sourceDetail.choosePicked}
          checked={mode === "picked"}
          onChange={() => chooseMode("picked")}
        />
        <span>
          <span className={styles.choiceLabel}>{copy.sourceDetail.choosePicked}</span>
          {/* Inheritance, said once and in a person's words: it is the sentence that stops somebody
              re-picking a folder every time they put a file in it. */}
          <span className={styles.choiceHint}>{copy.sourceDetail.chooseLede}</span>
        </span>
      </label>

      {/* A bordered box with its own scroll, so a deep tree does not push Save off the screen. The
          count is explicit picks — what they include is the tree's business, not the header's. */}
      {mode === "picked" ? (
        <div className={styles.treeBox}>
          <div className={styles.treeHead}>{copy.sourceDetail.chooseSelectedCount(selected.size)}</div>
          <div className={styles.treeBody}>
            <NodeChildren
              connectionId={sourceId}
              node={null}
              selected={selected}
              partial={partial}
              inherited={false}
              onBrowse={rememberChildren}
              onToggle={toggle}
              settingChoices={settingChoices}
              onChooseSetting={chooseSetting}
              onUnresolvable={report}
            />
          </div>
        </div>
      ) : null}

      {/*
 * Served data, not authored English — a node's own name is served the same way. `undefined` for every Source but Notion.
 */}
      {view.selection_note === undefined ? null : <p className={styles.sectionFacts}>{view.selection_note}</p>}

      {unresolvable.size === 0 ? null : (
        <p className={styles.sectionFacts}>{copy.sourceDetail.chooseUnresolvable(unresolvable.size)}</p>
      )}

      {nothingPicked ? <p className={styles.sectionFacts}>{copy.sourceDetail.choosePickRequired}</p> : null}

      <div className={styles.sectionActions}>
        <Button tone="primary" disabled={save.isPending || nothingPicked} onClick={() => void submit()}>
          {save.isPending ? copy.sourceDetail.chooseSaving : copy.sourceDetail.chooseSave}
        </Button>
      </div>

      {/*
 * ⚠ Both sentences or neither: the promise is *these go on the next sync*, and the
 *           qualification is that a sync which could not read the whole account defers the removal to
 *           one that can. Splitting them is how a delay becomes a support ticket.
 */}
      {saved ? (
        <>
          <p className={styles.sectionFacts}>{copy.sourceDetail.chooseSaved}</p>
          <p className={styles.sectionFacts}>{copy.sourceDetail.chooseSavedDeferred}</p>
        </>
      ) : null}
      {failure === null ? null : <InlineFailure error={failure} />}
    </Panel>
  );
}

interface TreeProps {
  readonly connectionId: string;
  readonly node: string | null;
  readonly selected: ReadonlySet<string>;
  readonly partial: ReadonlySet<string>;
  readonly inherited: boolean;
  readonly onBrowse: (parent: string | null, nodes: readonly BrowseNodeWire[]) => void;
  readonly onToggle: (id: string) => void;
  /** This screen's working `node_settings`, keyed by {@link pairKeyOf}. */
  readonly settingChoices: ReadonlyMap<string, NodeSettingEntryWire>;
  readonly onChooseSetting: (node: string, key: string, value: string) => void;
  readonly onUnresolvable: (ids: readonly string[]) => void;
}

/**
 * One node's children, one page at a time.
 *
 * Pages accumulate rather than replace: *Show more* appends the provider's own `next_page_token` and
 * the pages already on screen stay where they are. A tree that reloaded itself would move what somebody is about to click. and it is also why nothing here polls. every call is a request against somebody's Drive quota.
 */
function NodeChildren(props: TreeProps) {
  const [pages, setPages] = useState<readonly (string | undefined)[]>([undefined]);

  return (
    <ul className={styles.treeList}>
      {pages.map((token, index) => (
        <BrowsePage
          key={token ?? ""}
          {...props}
          pageToken={token}
          first={index === 0}
          last={index === pages.length - 1}
          onMore={(next) => setPages((current) => [...current, next])}
        />
      ))}
    </ul>
  );
}

function BrowsePage({
  node,
  pageToken,
  first,
  last,
  onMore,
  ...tree
}: TreeProps & {
  readonly pageToken: string | undefined;
  readonly first: boolean;
  readonly last: boolean;
  readonly onMore: (token: string) => void;
}) {
  const { connectionId, onUnresolvable, onBrowse } = tree;
  const page = useQuery(browseQueryOptions(connectionId, node, pageToken));
  const data = page.data;
  const unresolvable = data?.unresolvable;
  const more = data !== undefined && last ? data.next_page_token : null;

  useEffect(() => {
    if (data !== undefined) onBrowse(node, data.nodes);
  }, [data, node, onBrowse]);

  useEffect(() => {
    if (unresolvable !== undefined) onUnresolvable(unresolvable);
  }, [unresolvable]);

  if (data === undefined) {
    // A failed page is inline and local.
    if (page.isError) {
      return (
        <li>
          <InlineFailure error={page.error} />
        </li>
      );
    }
    // Pending: placeholder rows where the children will land, so an opened node visibly does
    // something. *Show more* lands here too — its page is the one pending.
    return (
      <li className={styles.treeLoading}>
        <Skeleton rows={first ? 3 : 1} />
      </li>
    );
  }

  return (
    <>
      {first && data.nodes.length === 0 ? <li className={styles.treeEmpty}>{copy.sourceDetail.chooseEmpty}</li> : null}

      {data.nodes.map((child) => (
        <li key={child.id}>
          <Node {...tree} node={child} />
        </li>
      ))}

      {more === null ? null : (
        <li>
          <Button tone="ghost" size="sm" onClick={() => onMore(more)}>
            {copy.sourceDetail.chooseMore}
          </Button>
        </li>
      )}
    </>
  );
}

/**
 * One row: `[chevron] [box] [icon] name` — the RnD picker's shape.
 *
 * The **chevron is the visible disclosure**; the name opens the node too, with the same handler, so
 * neither habit is wrong. A leaf gets an empty slot the chevron's width so every box lines up. The
 * checkbox stays the only thing that picks.
 */
function Node({ node, ...tree }: Omit<TreeProps, "node"> & { readonly node: BrowseNodeWire }) {
  const { selected, onToggle, settingChoices, onChooseSetting } = tree;
  const [open, setOpen] = useState(false);
  const checkbox = useRef<HTMLInputElement>(null);

  // The route's overlay is on the stored selection; the editor's current ancestors also include
  // unsaved picks/unpicks. Carry that inheritance down so descendants update without a save/read.
  const inherited = tree.inherited;
  const checked = inherited || selected.has(node.id);
  const mixed = !checked && tree.partial.has(node.id);

  useEffect(() => {
    if (checkbox.current !== null) checkbox.current.indeterminate = mixed;
  }, [mixed, checked]);

  return (
    <>
      <div className={styles.treeRow}>
        {node.has_children ? (
          <button
            type="button"
            className={styles.treeToggle}
            aria-expanded={open}
            aria-label={open ? copy.sourceDetail.chooseClose(node.name) : copy.sourceDetail.chooseOpen(node.name)}
            onClick={() => setOpen(!open)}
          >
            <ChevronRightIcon className={styles.treeChevron} />
          </button>
        ) : (
          <span className={styles.treeToggle} />
        )}
        <input
          type="checkbox"
          ref={checkbox}
          className={styles.fieldCheckbox}
          checked={checked}
          aria-checked={mixed ? "mixed" : checked}
          disabled={inherited}
          aria-label={inherited ? `${node.name} — ${copy.sourceDetail.chooseIncluded}` : node.name}
          onChange={() => onToggle(node.id)}
        />
        {node.has_children ? <FolderIcon className={styles.treeIcon} /> : <ItemIcon className={styles.treeIcon} />}
        {node.has_children ? (
          <button type="button" className={styles.treeName} aria-expanded={open} onClick={() => setOpen(!open)}>
            {node.name}
          </button>
        ) : (
          <span className={styles.treeName}>{node.name}</span>
        )}
        {inherited ? <span className={styles.treeHint}>{copy.sourceDetail.chooseIncluded}</span> : null}
        {node.settings.map((setting) => (
          <NodeSettingSelect
            key={setting.key}
            nodeName={node.name}
            setting={setting}
            value={settingChoices.get(pairKeyOf(node.id, setting.key))?.value ?? setting.value}
            onChange={(value) => onChooseSetting(node.id, setting.key, value)}
          />
        ))}
      </div>

      {/* Lazy: a node's children are asked for the first time it is opened, and not before. */}
      {open ? (
        <div className={styles.treeChildren}>
          <NodeChildren {...tree} node={node.id} inherited={checked} />
        </div>
      ) : null}
    </>
  );
}

/**
 * One setting of one node, as a native select.
 *
 * ⚠ **A value outside the options is shown as *gone*, not replaced** (§17 C38). A native select
 * handed a value it has no option for shows the first option instead, which would read as a choice
 * the person never made — and a save would then write it. So the stored value gets an option of its
 * own, labelled as gone, and stays selected until somebody picks something else.
 */
function NodeSettingSelect({
  nodeName,
  setting,
  value,
  onChange,
}: {
  readonly nodeName: string;
  readonly setting: NodeSettingWire;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const offered = setting.options.some((option) => option.value === value);
  return (
    <select
      className={styles.treeSetting}
      aria-label={`${nodeName} — ${setting.label}`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {offered ? null : <option value={value}>{copy.sourceDetail.chooseSettingGone(value)}</option>}
      {setting.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

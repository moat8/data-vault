import type { ReactNode } from "react";
import type { SupportBlock, SupportInline } from "@moat8/contract";

/**
 * **A support message, as React elements and never as HTML** — the same rule as `AnswerText.tsx`:
 * the words are an agent's or a customer's, relayed through Jira, and this page holds a session.
 * A link survives only with a scheme this allowlist names; the service filters too, and this is the
 * second lock.
 */
const LINKABLE = /^(https?:|mailto:)/i;

export function MessageBody({ blocks }: { readonly blocks: readonly SupportBlock[] }) {
  return <>{blocks.map((block, index) => <Block key={index} block={block} />)}</>;
}

function Block({ block }: { readonly block: SupportBlock }) {
  if (block.type === "paragraph") {
    return <p>{block.content.map((run, index) => <Run key={index} run={run} />)}</p>;
  }
  const items = block.items.map((item, index) => (
    <li key={index}>
      <MessageBody blocks={item} />
    </li>
  ));
  return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
}

function Run({ run }: { readonly run: SupportInline }) {
  let node: ReactNode = run.text;
  for (const mark of run.marks ?? []) {
    node = mark === "strong" ? <strong>{node}</strong> : mark === "em" ? <em>{node}</em> : <code>{node}</code>;
  }
  if (run.href !== undefined && LINKABLE.test(run.href)) {
    return (
      <a className="link" href={run.href} target="_blank" rel="noopener noreferrer">
        {node}
      </a>
    );
  }
  return <>{node}</>;
}

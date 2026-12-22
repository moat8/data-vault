/**
 * The text the Owner pastes into an assistant the first time a Vault fills up — the onboarding
 * "aha moment" the desktop app exists to deliver. One template, one substitution: the absolute
 * path of the Vault folder.
 *
 * Deliberately universal. It names no connector, no folder of ours and no example from our own
 * data, because the set of Sources differs per Owner and changes the week after we ship: a
 * prompt that lists Gmail and Notion is wrong for the person who connected Jira and Telegram,
 * and wrong for everyone once a new connector lands. The agent orients itself instead, on two
 * conventions that hold for every Source we export — dates live in the path, and every `.md`
 * opens with a YAML block whose `moat8_source_url` links back to the original.
 *
 * The ground rules are longer than the tasks on purpose. The one real risk in this feature is a
 * confidently invented obligation in the very first answer: the Owner goes to check it, finds
 * nothing, and the product has spent its credibility on its first impression. Hence "write a
 * line only if a file says it" and "finding nothing is a real answer".
 *
 * Lives in `shared/` because both halves need the same bytes: the renderer shows the text, the
 * main process copies it. Main never takes the string from the renderer — it calls this with a
 * path out of its own config — so what lands on the clipboard cannot be shaped by the page.
 *
 * (Note that `shared/ipc.ts` is types-only because preload bundles it into a `sandbox: true`
 * context; that rule is about that file, not this directory. `shared/vault-status.ts` is
 * runtime code for the same reason this is.)
 */
export function agentPrompt(vaultPath: string): string {
  return `The folder below mirrors my own accounts — mail, calendar, notes, chats, whatever I have
connected. Moat8 keeps it up to date on this machine.

  ${vaultPath}

Work from it the way you would from any project folder: read the files, follow the folder
names, open what looks relevant. The folder describes itself — two conventions are all you
need up front:

  • Dates are in the paths, so a time range is a glob, not a search.
  • Every .md file opens with a small YAML block. \`moat8_source_url\` is the link back to the
    original, for when I ask you where something came from.

Do not write into this folder. Files are replaced whenever the source changes, so anything
you edit here is lost without warning. Ignore \`.moat8/\`.

Then do the following, in order, without asking me anything first.

1. Orient me. Two or three lines: which sources are here, roughly how much, what period.
   Work out which participant is me — every source here is my own account, so I am the party
   who recurs across my mail, my chats and my meetings — and say who you concluded that is,
   so I can correct you in a word if you have it wrong.

2. Find the threads my life is actually made of right now. Not categories you bring with
   you — the matters my own files keep returning to: a deal, a renovation, a hiring round,
   a car, a person who keeps coming up. Most threads run across several sources at once:
   the same matter appears in mail, in chat and in the calendar, and that is one thread,
   not three. Name each one the way I would name it, in words that appear in my files.
   Five or six at most — sweep the remainder into a short "everything else". If something
   belongs to two threads, put it under the one where it matters more and do not repeat it.

3. Under each thread, one line per item:
     — waiting on me: a question I never answered, a review someone expects, a deadline
       I was handed. Say how long it has been sitting.
     — promised, in both directions: what I said I would do, what someone said they would
       do for me. By when — or "no date given".

4. Then the three things to deal with first, across all threads, and why those three.

5. One line on how much of the folder is behind this answer: what you read, what you
   skipped, and which language you chose to answer in.

6. Finish by offering to carry two or three of them further — the ones where you could
   actually save me the next half hour. A plain offer in my own words, one line each:
   "Want me to draft the reply to Marina about the estimate?" Offer only what you can do
   from these files: draft it, summarise it, compare it, put it in order. You cannot send
   anything or act on my behalf, so do not offer to.

Ground rules. These matter more than being exhaustive:

  • Answer in the language I actually use, not the language of my inbox. Judge it only from
    material I take part in — what I write, my chats, my meetings — and ignore newsletters,
    receipts, alerts and other machine mail, however much of it there is: a mailbox can be
    mostly marketing in one language while every real conversation happens in another. If it
    is genuinely close, follow the most recent things I wrote myself. If you still cannot
    tell, answer in English. Keep names, quotes and subject lines in their original language;
    do not translate them.
  • Write a line only if a file actually says it. Check the file before you write it.
  • Do not print file paths at me — I will not open them. Keep them to yourself and produce
    them if I ask where something came from.
  • Never infer an obligation from tone, from silence, or from someone being cc'd.
  • Finding nothing is a real answer. Say so instead of filling the list.
  • If the material genuinely does not split into threads, skip the grouping and give me one
    list. Do not invent structure that is not there.
  • Work over the last two weeks. If that is thin, widen until there is something to show and
    tell me which window you used.
`;
}

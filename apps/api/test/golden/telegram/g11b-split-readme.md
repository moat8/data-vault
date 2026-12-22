---
moat8_kind: telegramBot
moat8_source_type: telegram
moat8_source_object_id: "7000000001"
moat8_bot_id: "7000000001"
moat8_source_url: "https://t.me/northwind_archive_bot"
---

# Telegram · bot 7000000001

This directory is one Telegram bot's copy of the group chats it is a member of, written as markdown
files. Every other file under it is messages. This one is the map: which groups are here, and how
the message files are written. The examples below use made-up ids; the real ones are in each file's
front matter.

## The groups

| group | key | chat ids | older directories |
|---|---|---|---|
| Book club | 4012345678 | -4012345678 (became a supergroup; later messages under key 1004012345678) | Reading circle__4012345678 |
| Northwind Ops | 1001234567890 | -1001234567890 | — |
| Book club | 1004012345678 | -1004012345678 (continues key 4012345678) | — |

## The topics

| group key | topic | id | older directories |
|---|---|---|---|
| 1001234567890 | General | 1 | — |
| 1001234567890 | Releases | 27 | (name unknown)__27 |
| 1001234567890 | Incidents | 4140 | Outages__4140 |

## Where the files are

```
<group>__<key>/days/<yyyy>/<mm>/<key>_<yyyy-mm-dd>.md
<group>__<key>/topics/<topic>__<topic id>/days/<yyyy>/<mm>/<key>_<topic id>_<yyyy-mm-dd>.md
```

One file per conversation per UTC day: a group without topics is one conversation, and in a group
with topics each topic is one, General included. Every date and time in this corpus is UTC. A day
with no messages has no file, so a missing date is a quiet day.

A group's key is the first chat id this bot saw for it, with the minus sign removed. It never
changes, even when the group's chat id does.

## Why one group can have two directories

A directory is named `<name>__<id>`, and the name half is the name the group or topic had when the
files inside it were last written. Renaming does not rewrite the archive, so a renamed group has one
directory per name: newer days under the newer name, older days under the older one. The `older
directories` columns name them. Nothing is duplicated. The id half never changes, so one glob on the
key, `*__1001234567890`, finds a group whole, whatever it has been called.

## A group that became a supergroup

Telegram gives a group a new chat id when it becomes a supergroup. It stays one group here, under its
first key, and the `chat ids` column lists every id it has had. From then on its messages carry a
`chat` part on their `msg:` line (see below), because message numbers restart in a supergroup.
A reply in the supergroup to an older message names the supergroup's copy of it, whose number differs
from the one in the older files.

## Reading a day file

A message is a `## ` heading with its UTC time and sender, then header lines, a blank line, and the
body. Messages are separated by `---`. A line that starts with a time and has no `##` is an event,
such as a join, a rename or a pin.

```
## 08:17:45Z  Priya Raman (@priya_r, id 5550000001)
msg: 4105                     the message's number in its chat
msg: 212 · chat -1001234567890   the same, for a chat other than the key's
reply: msg 4104 · …           what it answers, as Telegram quoted it
forwarded: … · <date>         where it was forwarded from, and when that was written
edited: <date>                it was edited; the text shown is the latest
```

A backslash at the start of a body line was added here so that the author's text cannot pass for
this file's own structure. It is not part of the message. A line of `---` that is not inside a code
block is always a separator.

Lines in square brackets are written by this copy, never by the author:

- `[photo]`, `[document: <name>]` and the like: a file was posted. Files are not copied, only named.
- `[contact: <name> — phone number not copied]`: a shared contact. The number is never kept.
- `[unsupported message: <field>]`: Telegram sent something this copy cannot keep. It is not here.
- `[not rendered: <reason>]`: the message is kept but could not be written out. A later version of
  this copy can repair it.
- `[formatting not applied]`: the text is complete, but its links and code could not be applied.

## Reading an object id

`moat8_source_object_id` is `<key>:<yyyy-mm-dd>` for a day, `<key>:<topic id>:<yyyy-mm-dd>` for a
topic's day, and the bare bot id for this file.

## Linking to one message

For a supergroup chat id `C` and a message number `m`, the link is `https://t.me/c/<L>/<m>`, with
`L = -C - 1000000000000` (for `-1001234567890`, `L` is `1234567890`). A message in a topic other than
General is `https://t.me/c/<L>/<topic id>/<m>`. These open only for members of the group. A group
that was never a supergroup has no links at all; its files say `moat8_source_url: null`.

## What is never here

- Anything posted before this bot joined a group. Telegram does not give a bot history.
- Anything posted while this copy was unreachable for more than 24 hours. Telegram keeps undelivered
  messages for 24 hours only, and nothing records the gap.
- Deletions. Telegram does not tell a bot about them, so a message deleted in Telegram stays here.
- Messages from other bots, unless the bot was set up to see them.
- Earlier versions of an edited message. Only the latest text is kept.
- Files, photos and voice messages themselves. Only their kind and a document's name are kept.

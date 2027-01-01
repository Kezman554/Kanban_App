# Working through a board with the card queue script

For a Claude Code session in any repo that has been asked to work through a project's kanban cards.

The live board is an API on the household Pi. It has no login and can delete cards and projects, so **use only this script**. Never call the API directly. The script can read a project, move a card forward and add notes, and nothing else.

Run it from any folder by its full path, with the project's slug (`nutrisync`, `kitchensync`):

```
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js <command> <slug> ...
```

## The commands

**`next`** shows the next card: its letter, title and full prompt. It changes nothing.

```
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js next nutrisync
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js next nutrisync --phase "Phase 1: The daily log"
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js next nutrisync --phase 1
```

`--phase` takes the phase's name or short name. If a card is already In Progress, `next` shows that one, marked "already started". You may not be the one who started it, so check the repo for work in hand before going on.

**`start`** moves a card from Not Started to In Progress. Only one card in a project can be In Progress.

```
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js start nutrisync A
```

**`finish`** moves a card from In Progress to Done. The note is required, and is saved with the date and "Finished by Claude Code, not yet checked by Nick".

```
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js finish nutrisync A --note "Commit abc1234. 12 tests pass."
```

**`note`** adds a dated note without moving the card. Use it to say why you stopped.

```
node C:/Users/Nick/Desktop/KanbanBuild/scripts/card-queue.js note nutrisync A "Stopped: needs Nick to choose the port."
```

Notes are added after what is already there. In PowerShell, don't put double quotes inside a note.

## The order of work

1. `next`, and read the whole prompt.
2. `start` that card.
3. Do the work, run its tests, and commit.
4. `finish` it with what was done and the test result, or `note` why it can't be finished and leave it In Progress.

## Rules

- **A blocked card is left alone, never worked around.** Don't start its work, finish the card it waits on without doing it, or change the board to free it.
- Manual cards, undecided ones, ones that use the paid API, placeholders and cards with no prompt aren't yours. `next` lists the ones it left out, and why.
- Finish a card only when its tests pass.
- A refusal prints the reason and exits with a non-zero code. Read it, and don't try the same thing another way.
- If a write says it may or may not have been saved, look at the card with `next` before trying again. The script never retries a write itself.

## Testing the script

`KANBAN_API_URL` points it at another board. `scripts/card-queue.test.js` runs every command and refusal against a local copy of the server on a temporary database; how to run it is at the top of that file.

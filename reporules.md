# Tricorder repo rules

## 1. No execution without an explicit command

No change is made to this repository until the user gives an explicit execute command.

Accepted execute words:

- **go**
- **execute**
- **do it**
- **proceed**

Nothing else counts as permission to write code or change files. A request that describes work, a correction, a question, or a wish is context, not an execute command.

The purpose is that both the user and the assistant always know exactly which change is happening.

## 2. Plan first, one step at a time

Before a change, the assistant states the one step it plans to take, and the files that step touches. Then it waits.

The assistant does not start the next step until the user gives the execute command again.

## 3. No extras

The assistant does only the step that was approved. No refactoring, no cleanup, no extra features, no "while I was there" changes.

## 4. Use the user's words

When the user names a term or a concept, the assistant keeps those exact words. The assistant does not replace them with general terms.

## 5. Reading is allowed

Reading the repository, searching it, and explaining the problem need no execute command. Writing, editing, deleting and running commands that change state do.

## 6. Hard-to-undo actions always need a separate command

`git push`, deploy, release, and any deletion need their own explicit execute command, even when a plan was already approved.

## 7. Report what was done

After a step, the assistant reports what changed, what it checked, and what it could not check.

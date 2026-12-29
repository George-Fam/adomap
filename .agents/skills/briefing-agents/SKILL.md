---
name: briefing-agents
description: Use when handing work to another agent, correcting its output, or reviewing what an agent did.
---

# Briefing agents

A worker starts with nothing but your brief. Give enough context so it does not repeat solved work or break other parts. Do not dictate a design you have not verified in the code.

## Coding workers

Give a coding worker:
- The problem and why it matters.
- Any cause already traced, with the file and function.
- The rule the result must follow, with the cases that must hold.
- Decisions already made, stated as decisions.
- Limits that protect other parts (for example: do not change a shared model that other charts read).
- Which files it owns, which files other workers own, and when to stop and ask.
- The checks it must run.

Make clear what each statement in the brief is:
- A checked fact: verified in the code. Tell the worker to report when a fact turns out wrong instead of working around it.
- A decision: a settled choice that stands.
- An idea: a suggestion the worker may replace with a better one, giving the reason.

Do not dictate a solution without reading the code in depth. State what the user or reader must be able to trust, and leave the worker free to check the code and pick a simpler design that fits.

How much to settle in advance depends on the task and the worker. A small routine change for a lighter model needs more given up front. A change whose hard part is unknown needs a stronger model and more room. Either way, always give the checks it must run.

## Check briefs

Ask for a before-and-after comparison with the same inputs. Also ask what the check could not see.

## Acting on a brief

Stop before building and report options when:
- The work needs a new or changed saved or shared data shape.
- The work needs a new permission.
- The code shows the brief is wrong about the cause.

## Antigravity as writer

Give the facts, the audience, and what differs from the writer's understanding when fixing a draft. Leave wording, structure and placement to it. Limits are fine: target files, length, no em dashes, run no command.

- Poor: "Remove the sentence in Proposal and add this under Done when."
- Good: "The PDF is a preference that depends on the cost, not a settled decision."

The first moves text around. The second lets the writer fix every place the misunderstanding touched.

## Antigravity as reviewer

Antigravity is useful because it is a different model and sees other things. Do not tell it what the author concluded. Give the intent of the change and what to look for.

## Corrections

State what is wrong and why it matters to the reader or user. Leave the fix to the worker.

## Receiving a review

Treat review findings as claims, not facts. Check each finding against the code, reproduce it where possible, fix only what is real, and report for each finding whether it was real and why.

## Reports

The receiver acts on a report without seeing the work. Require:
- What ran and its real results, what failed, and what was not verified.
- No processes left running. Do not wait on `pgrep -f "<text>"`: the loop matches its own command line and never ends. Wait on the job itself.

## Running `agy` unattended

With no person present, `agy` cannot approve shell commands, so a brief that needs them stalls. Put flags before `-p` and state that only file tools are available. Always set a timeout so a stall cannot block forever:

- Write (in the worktree, 1–2 files per run): `timeout 300 agy --mode accept-edits -p "<brief>"`
- Review (`<folder>` holds what to read, such as a saved diff): `timeout 300 agy --mode plan --add-dir <folder> -p "<brief>"`

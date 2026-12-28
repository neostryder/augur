---
name: pick
description: Asks Augur which model should do a task, under the owner's rules and the current usage, and offers to run it there.
argument-hint: "[what the task is]"
---

# Pick a model with Augur

Use the task the person gave in the arguments, or ask for one. If they assigned a model, look up its route with `augur_routes` and use it. When the model is open:

1. Decide how sensitive the task's data is: public, internal, sensitive or regulated. Take the highest tier the task touches, and ask when it is unclear. A model is only used for data at or below the tier its rules allow.
2. Call `augur_pick` with the task, the activity if it is obvious, and that data tier. Augur draws the pick from each route's odds, so two calls for the same task can land on different models. Pass `best_only` when the person wants the top score every time, and `snippet` when the task is drafting one sentence or one bullet with no other prose to go with it.
3. Report the pick, its odds, the reason Augur gave and the routes that reach it. When the pick was drawn over a route that scored higher, the reason says so. If no model is permitted, say that and give the reason Augur returned.
4. Offer to run the task with `augur_run` on the chosen route. When the person will want follow-ups on a Grok or Codex route, pass a short `conversation` name, and later runs with that name resume the same session. `packs` adds charter packs and `no_charter` sends the prompt without the charter.

`augur_pick_preview` shows route scores and odds. Set the exact route in `augur_run` when the person chooses a model.

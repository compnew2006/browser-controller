## The task layer

Single tool calls are for driving. Tasks are for verified, resumable work with an evidence trail.

`browser_task_start` takes a goal and plans a small read-only sequence — navigate to a URL named in the goal (or list tabs), then read the page back — verifying each step after it runs and recording evidence of what was done and what proved it. Tasks pause instead of failing: for a login wall, for your answer to a pending question, or as `paused-user-control` while you hold the tab (shield setting on); `browser_task_resume` re-reads the page before continuing, and an interrupted step is reconciled rather than blindly replayed. Approvals, when a step needs one, carry parameter key names only, never values.

Honest scope: the public planner emits no mutating steps today. Clicking, typing, and filling are done with the browser tools directly; the task machinery — verification, evidence, pause/resume, reconciliation — guards the steps a task runs and is where mutating plans will land.

The side panel shows tasks with their steps, pending **Questions**, and the **Evidence** report, alongside Tabs, Agents, Activity, and Settings.


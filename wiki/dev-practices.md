# Development Practices

How we run the development process and manage its documentation.

## 1. Development Pipeline

- **Business analysis & requirements:** Presentations and requirement docs that frame the problem, constraints, and non-goals. Kept locally or shared on a case-by-case basis (with heavy attachments hosted on external/integrated services). Not maintained or commited. Could be filed as archives if we do highly regulated work.

- **Specification & plan:** First specify what to build, then break the work into small, reviewable, and testable stages to stay agile and avoid complexity explosions. Authored locally through pair work (suggestions, GR if with agent) and turned into an issue when prepped.

- **Implementation & tests:** Build the change and its tests according to the plan. The work is being done in a work tree. Cold be the main one. At the end of each plan phase the dev/agent commits. And at the end of the plan a PR is created marked for review.

- **Local staging review:** Changes are walked through, revised, and staged locally in Guided Review.

- **PR & archived reviews:** Once settled, commit reviews are posted as PR comments as the permanent record, and local `.review.md` files are discarded. The PR review can be comprehensive, though it is mainly for security and team cooperation.

- **Project documentation:** Living, high-level docs (architecture overview, usage, onboarding) updated at the end of the work. Stays above code-level detail so it does not churn on routine edits.

## Discussion

### Work Tracking

Work trackers serve four roles, with **Kanban** acting as the flow-control view across them:

- **Intake & backlog:** Capture bugs, features, and ideas without cluttering active work.
- **Decomposition:** Split initiatives and milestones into concrete, reviewable work items.
- **Flow & state (Kanban):** Track active work across states (`Backlog → Planned → In Progress → In Review → Done`), surface blockers, and limit WIP.
- **Historical ledger:** Hold execution plans and checklists linked to the commits/PRs that closed them, retiring cleanly on completion.

Buffer:


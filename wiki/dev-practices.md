# Development Practices

How we run the development process and manage its documentation.

## 1. Development Pipeline

- **Business analysis & requirements:** Presentations and requirement docs that frame the problem, constraints, and non-goals. Kept locally or shared on a case-by-case basis (with heavy attachments hosted on external/integrated services); point-in-time, not maintained after shipping.

- **Specification & plan:** First specify what to build, then break the work into small, reviewable, and testable stages to stay agile and avoid complexity explosions. Authored locally (e.g., in Guided Review), then kept/synced in the work item (issue) body; point-in-time, retiring when the work item closes rather than being maintained as a living mirror of the code.

- **Implementation & tests:** Build the change and its tests according to the plan. Concludes with a proposed, tested implementation in the working tree, not yet staged (mostly done by AI at this point).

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
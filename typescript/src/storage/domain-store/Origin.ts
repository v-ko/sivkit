/**
 * Identity-compared runtime token identifying the source of a store change.
 *
 * Two instances with the same diagnostic `name` are distinct sources (`===`).
 * Never serialized into deltas, commits, snapshots, or wire messages.
 */
export class Origin {
    constructor(public readonly name: string) {}

    toString(): string {
        return `Origin(${this.name})`;
    }
}

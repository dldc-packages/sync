/** One entry of the outbox, restored to the app's `Action` type. */
export interface OutboxAction<Action> {
  ts: string;
  action: Action;
}

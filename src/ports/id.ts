/** ID source for report, call and correlation IDs (lower-case UUIDs, as required by contracts/schemas/). */
export interface IdPort {
  newId(): string;
}

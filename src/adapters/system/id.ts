import { randomUUID } from "node:crypto";
import type { IdPort } from "../../ports/id.js";

export const uuidIds: IdPort = {
  newId: () => randomUUID(),
};

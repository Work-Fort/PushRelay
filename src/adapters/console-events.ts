import type { EventPort } from "../core/index.js";

/** One line of JSON for each event. */
export const consoleEvents: EventPort = {
  report: (event) => {
    const text = JSON.stringify(event);
    if (event.type === "internal_error") console.error(text);
    else console.log(text);
  },
};

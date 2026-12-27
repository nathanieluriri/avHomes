import { SCREEN_MAX } from "@avhomes/contracts";

/* Contact and bank details, invite links and keys are on some screens, and Loopy is not given them. */
const PRIVATE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:\+|\b0)\d(?:[ ().-]?\d){7,}|\b\d{9,}\b|[\w-]{24,}/g;

const fieldsIn = (main: HTMLElement): string[] =>
  [...main.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")].flatMap((el) => {
    if (!el.getClientRects().length || ["password", "hidden", "file", "radio", "search"].includes(el.type)) return [];
    const label = (el.getAttribute("aria-label") ?? el.labels?.[0]?.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!label) return [];
    const value =
      el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text : el.type === "checkbox" ? ((el as HTMLInputElement).checked ? "on" : "off") : el.value;
    return [`${label.slice(0, 60)}: ${value?.trim().slice(0, 160) || "empty"}`];
  });

/** What the person can see on the page right now, as plain text. */
export function readScreen(): string | undefined {
  const main = document.querySelector<HTMLElement>(".c-main, main.m-body");
  if (!main) return undefined;
  const lines = main.innerText.replace(/\t+/g, " | ").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const fields = fieldsIn(main);
  const boxes = fields.length ? `\nBoxes on this page:\n${fields.join("\n")}`.replace(PRIVATE, "[hidden]").slice(0, SCREEN_MAX / 3) : "";
  const text = lines.join("\n").replace(PRIVATE, "[hidden]").slice(0, SCREEN_MAX - boxes.length) + boxes;
  return text || undefined;
}

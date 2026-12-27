const MONEY = /[₦$£€]\s?([\d,]+(?:\.\d+)?)/g;
const PERCENT = /(\d+(?:\.\d+)?)\s?%/g;
const NOUNS = String.raw`deals?|sales?|listings?|homes?|propert(?:y|ies)|enquir(?:y|ies)|buyers?|leads?|marketers?|partners?|people|members?|visits?|views?|subscribers?|posts?|payments?|days?|staff`;
const COUNT = new RegExp(String.raw`(?<![₦$£€\d.,])(\d[\d,]*)\s+(?:(?:new|live|open|closed|approved|active|pending|waiting|sold|different|site|draft|published|unpaid|overdue)\s+)?(?:${NOUNS})\b`, "gi");

const numbers = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => ({ said: m[0], n: Number(m[1]!.replace(/,/g, "")) }));
const plain = (text: string) => text.replace(/\*\*/g, "").replace(/₦\s+/g, "₦");

/** Figures whose name matters: calling 12 listings "12 deals" is wrong even though 12 is real. */
type Thing = "deals" | "listings" | "enquiries" | "visits" | "people";
const thingIn = (words: string): Thing | null =>
  /\bdeals?\b|\bsales?\b/i.test(words)
    ? "deals"
    : /listings?|homes?|propert/i.test(words)
      ? "listings"
      : /enquir/i.test(words)
        ? "enquiries"
        : /visits?|views?/i.test(words)
          ? "visits"
          : /marketers?|people|members?/i.test(words)
            ? "people"
            : null;

interface Named {
  kept: Set<number>;
  commission: Set<number>;
}

export class Evidence {
  private money = new Set<number>();
  private percents: number[] = [];
  private counts = new Set<number>();
  private things: Record<Thing, Set<number>> = { deals: new Set(), listings: new Set(), enquiries: new Set(), visits: new Set(), people: new Set() };
  private named: Named = { kept: new Set(), commission: new Set() };

  addText(text: string): void {
    for (const { said, n } of numbers(plain(text), COUNT)) {
      const thing = thingIn(said);
      if (thing) this.things[thing].add(n);
    }
    for (const [, part, rest] of text.matchAll(/\b(\d+) of (\d+ \w+)/g)) {
      const thing = thingIn(rest!);
      if (thing) this.things[thing].add(Number(part));
    }
    for (const { n } of numbers(text, MONEY)) this.money.add(n);
    for (const { n } of numbers(text, PERCENT)) this.percents.push(n);
    for (const { n } of numbers(text, /(?<![\d.,])(\d[\d,]*)(?![\d.])/g)) this.counts.add(n);
  }

  addData(data: unknown): void {
    this.addText(JSON.stringify(data));
    this.walk(data);
  }

  private walk(value: unknown): void {
    if (Array.isArray(value)) return value.forEach((v) => this.walk(v));
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.label === "string") this.name(row.label, [row.value, row.first, row.second]);
    for (const [key, v] of Object.entries(row)) {
      if (typeof v === "object") this.walk(v);
      else this.name(key, [v]);
    }
  }

  private name(label: string, values: unknown[]): void {
    const thing = /per |average/i.test(label) ? null : thingIn(label);
    if (thing) {
      for (const v of values) {
        const n = /^(\d[\d,]*)(?![\d,.%])/.exec(String(v ?? ""))?.[1];
        if (n) this.things[thing].add(Number(n.replace(/,/g, "")));
      }
    }
    const set = /kept/i.test(label) ? this.named.kept : /commission/i.test(label) ? this.named.commission : null;
    if (set) for (const v of values) if (typeof v === "string") for (const { n } of numbers(v, MONEY)) set.add(n);
  }

  /** What is wrong with a sentence, in words the model can act on. Empty when every figure holds up. */
  problems(sentence: string): string[] {
    const text = plain(sentence);
    const found: string[] = [];
    for (const { said, n } of numbers(text, MONEY)) if (!this.money.has(n)) found.push(`${said} is not in the data`);
    for (const { said, n } of numbers(text, PERCENT)) {
      const places = /\.(\d+)/.exec(said)?.[1]?.length ?? 0;
      if (!this.percents.some((p) => Number(p.toFixed(places)) === n)) found.push(`${said} is not in the data`);
    }
    for (const { said, n } of numbers(text, COUNT)) {
      const thing = thingIn(said);
      const known = thing && this.things[thing].size > 0 ? this.things[thing] : this.counts;
      if (!known.has(n)) found.push(`"${said}" is not in the data`);
    }
    const { kept, commission } = this.named;
    const mislabelled = (pattern: RegExp, set: Set<number>, name: string) => {
      if (set.size) for (const { said, n } of numbers(text, pattern)) if (!set.has(n)) found.push(`"${said}" is wrong, that figure is not ${name}`);
    };
    mislabelled(/\bkept\s+₦([\d,]+(?:\.\d+)?)/gi, kept, "what AV Homes kept");
    mislabelled(/₦([\d,]+(?:\.\d+)?)\s+(?:in |of |as )commission\b/gi, commission, "commission");
    mislabelled(/\bcommission\s+(?:was|is|of|came to)\s+₦([\d,]+(?:\.\d+)?)/gi, commission, "commission");
    return found;
  }
}

const sentences = (line: string) => line.split(/(?<=[.!?]\**)\s+(?=[A-Z₦$£€*\d])/);

export const problemsIn = (text: string, evidence: Evidence): string[] => text.split("\n").flatMap((line) => sentences(line).flatMap((s) => evidence.problems(s)));

/** The answer without any sentence that says something the data does not. */
export const keepProven = (text: string, evidence: Evidence): string =>
  text
    .split("\n")
    .map((line) => (line.trim() ? sentences(line).filter((s) => evidence.problems(s).length === 0).join(" ") : ""))
    .filter((line, i, all) => line.trim() || (i > 0 && all[i - 1]?.trim()))
    .join("\n")
    .trim();

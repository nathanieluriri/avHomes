import type { SpotlightGuideId } from "./guides";
import type { SignaturePrefs } from "./signature";

/** What Loopy sends to the screen. Every figure here comes from the records, never from the model. */
export const ASSISTANT_NAME = "Loopy";
export const QUESTIONS_PER_CHAT = 20;
export const QUESTION_MAX = 500;
export const QUOTE_MAX = 400;
export const FEEDBACK_MAX = 500;
/** How much of the page on screen goes along with a question. */
export const SCREEN_MAX = 4_000;

interface BlockHead {
  title: string;
  period: string;
  note?: string;
}

export interface StatsBlock extends BlockHead {
  kind: "stats";
  rows: { label: string; value: string; change?: string; total?: boolean }[];
}

export interface TableBlock extends BlockHead {
  kind: "table";
  columns: { label: string; numeric?: boolean }[];
  /** `to` opens the record the row is about. */
  rows: { cells: string[]; to?: string }[];
}

export interface BarsBlock extends BlockHead {
  kind: "bars";
  rows: { name: string; size: number; value: string; sub?: string; to?: string }[];
}

export interface DaysBlock extends BlockHead {
  kind: "days";
  days: { day: string; size: number; value: string }[];
}

/** Loopy never changes anything. He hands over one of these and the person does it. */
export interface GuideLink {
  /** A walkthrough that points at each thing on the real screen. */
  tour?: SpotlightGuideId;
  to: string;
}

export interface GuideBlock extends BlockHead {
  kind: "guide";
  steps: string[];
  guide: GuideLink;
}

export interface TodoBlock extends BlockHead {
  kind: "todo";
  rows: { title: string; detail: string; guide: GuideLink | null }[];
}

/** A signature Loopy drew. It is saved only when the person presses the button on it. */
export interface SignatureBlock extends BlockHead {
  kind: "signature";
  whose: "mine" | "team";
  prefs: SignaturePrefs;
  html: string;
  text: string;
  /** Profile details that change along with it. */
  details?: { name?: string; title?: string; phone?: string };
}

/** Email sending changes Loopy prepared. They are saved, and the test sent, only when the person presses the button. */
export interface EmailSetupBlock extends BlockHead {
  kind: "email-setup";
  changes: { dailyLimit?: number; senderMailboxId?: string };
  rows: { label: string; value: string; was?: string }[];
  /** Always the person's own address. */
  testTo: string | null;
}

export type AssistantBlock = StatsBlock | TableBlock | BarsBlock | DaysBlock | GuideBlock | TodoBlock | SignatureBlock | EmailSetupBlock;

export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  quote: string | null;
  blocks: AssistantBlock[];
  /** False for answers from before every figure was checked. */
  checked: boolean;
  rating: "up" | "down" | null;
  /** Why it was liked or disliked, in the person's own words. */
  feedback: string | null;
  createdAt: number;
}

export interface AssistantChat {
  id: string;
  title: string;
  updatedAt: number;
}

export interface AssistantUsage {
  enabled: boolean;
  /** Share of today's allowance used, 0 to 100. Never rounded down, and 100 only when it is really gone. */
  you: number;
  everyone: number;
  /** Nothing more can be asked until it resets. */
  spent: boolean;
  /** About how many more questions fit today, from what recent ones really cost. */
  questionsLeft: number;
  resetsAt: number;
}

export type AssistantEvent =
  | { type: "start"; chat: AssistantChat; question: AssistantMessage }
  | { type: "status"; text: string }
  | { type: "answer"; message: AssistantMessage; usage: AssistantUsage }
  | { type: "error"; message: string; usage?: AssistantUsage };

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage, AuthUser, EmailSetupBlock, Role } from "@avhomes/contracts";
import { answer } from "./answer";
import type { Read, ToolScope } from "./scope";

const RECORDS: Record<string, unknown> = {
  "/admin/settings/mail": { mail: { provider: "hostinger", dailyLimit: 1000, senderMailboxId: "", senderAddress: "" } },
  "/admin/mail/queue": { queue: { waiting: 2, waitingNewsletters: 0, sentLastDay: 40, pausedUntil: 0, pauseReason: "" } },
  "/admin/mail/failures": {
    items: [{ id: "f1", to: "a@example.com", subject: "Hello", reason: "hostinger: 429 ERR_RATE_LIMITED", at: Date.now(), resentAt: null }],
    missed: [{ subject: "Hello", people: 1, reached: 0, lastAt: Date.now() }],
    open: 1,
    clearedAt: 0,
  },
  "/admin/mail/mailboxes": { mailboxes: [{ resourceId: "m1", address: "info@avhomesltd.com" }, { resourceId: "m2", address: "sales@avhomesltd.com" }] },
};

async function ask(role: Role, args: object, reply = "It is on the card. Press the button to save it.") {
  const offered: string[][] = [];
  const heard: string[] = [];
  let turn = 0;
  const ai = {
    run: async (_model: string, input: unknown) => {
      const { tools, messages } = input as { tools: { function: { name: string } }[]; messages: { role: string; content: string }[] };
      offered.push(tools.map((t) => t.function.name));
      heard.push(messages.at(-1)!.content);
      turn += 1;
      const message = turn === 1 ? { content: "", tool_calls: [{ id: "1", function: { name: "set_up_email", arguments: JSON.stringify(args) } }] } : { content: reply };
      return { choices: [{ message }] };
    },
  };
  const scope: ToolScope = {
    now: Date.now(), app: false, path: "/admin", asked: null,
    user: { id: "u1", role, email: "owner@example.com", displayName: "Owner" } as AuthUser,
    read: (async (path: string) => RECORDS[path]) as Read,
  };
  const question = { id: "q", role: "user", text: "Set up our email", quote: null, blocks: [], checked: true } as unknown as AssistantMessage;
  const found = await answer({ ai, scope, page: {}, history: [], question, chatId: "c", lessons: "", onStatus: () => {}, onNeurons: () => {} });
  return { ...found, offered, heard };
}

test("the owner gets one card with the limit, the mailbox and a test to their own address", async () => {
  const { blocks, text } = await ask("owner", { daily_limit: 3000, send_as: "Sales@avhomesltd.com", test: true });
  const block = blocks[0] as EmailSetupBlock;
  assert.deepEqual(block.changes, { dailyLimit: 3000, senderMailboxId: "m2" });
  assert.equal(block.testTo, "owner@example.com");
  assert.match(text, /Press the button/u);
});

test("an unknown mailbox draws nothing and offers the real ones", async () => {
  const { blocks, heard } = await ask("owner", { send_as: "someone@else.com" });
  assert.equal(blocks.length, 0);
  assert.match(heard[1]!, /info@avhomesltd\.com, sales@avhomesltd\.com/u);
});

test("asking only to look changes nothing", async () => {
  const { blocks, heard } = await ask("owner", {});
  assert.equal(blocks.length, 0);
  assert.match(heard[1]!, /"sentInTheLast24Hours":40/u);
  assert.match(heard[1]!, /too many at once/u);
});

test("he never claims to have saved it", async () => {
  const { text } = await ask("owner", { daily_limit: 3000 }, "I have saved the new limit.");
  assert.doesNotMatch(text, /I have saved/u);
});

test("only the owner and developers are offered it", async () => {
  for (const role of ["agent", "editor", "support", "accountant"] as Role[]) {
    const { offered, blocks } = await ask(role, { daily_limit: 3000 });
    assert.ok(!offered[0]!.includes("set_up_email"), role);
    assert.equal(blocks.length, 0, role);
  }
});

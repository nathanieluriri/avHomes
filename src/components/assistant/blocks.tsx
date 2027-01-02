import { createContext, useContext, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Footprints } from "lucide-react";
import type { AssistantBlock, BarsBlock, DaysBlock, GuideLink } from "@avhomes/contracts";
import { useDone } from "./done";
import { EmailSetupCard } from "./EmailSetupCard";
import { SignatureCard } from "./SignatureCard";

/** Starts a walkthrough on the real screen, and gets the panel out of its way. */
export const StartGuide = createContext<(card: string, guide: GuideLink) => void>(() => undefined);

function ShowMe({ card, guide }: { card: string; guide: GuideLink }) {
  const start = useContext(StartGuide);
  const done = useDone(card);
  if (!guide.tour) {
    return (
      <Link className="lp-show" href={guide.to}>
        Open screen <ArrowRight size={15} aria-hidden="true" />
      </Link>
    );
  }
  if (done) {
    return (
      <button type="button" className="lp-show is-done" disabled>
        <Check size={15} aria-hidden="true" /> Done
      </button>
    );
  }
  return (
    <button type="button" className="lp-show" onClick={() => start(card, guide)}>
      <Footprints size={15} aria-hidden="true" /> Show me
    </button>
  );
}

function Days({ block }: { block: DaysBlock }) {
  const [at, setAt] = useState<number | null>(null);
  const most = Math.max(...block.days.map((d) => d.size), 1);
  const best = block.days.findIndex((d) => d.size === most);
  const shown = block.days[at ?? best];
  const first = block.days[0];
  const last = block.days.at(-1);
  return (
    <div className="lp-days">
      <p className="lp-days__read">
        <span>{at === null ? `Highest: ${shown?.day ?? ""}` : shown?.day}</span>
        <strong>{shown?.value}</strong>
      </p>
      <div
        className="lp-days__bars"
        role="img"
        aria-label={`${block.title}, ${block.period}. Highest: ${block.days[best]?.day ?? "none"}, ${block.days[best]?.value ?? ""}`}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const i = Math.floor(((event.clientX - box.left) / box.width) * block.days.length);
          setAt(Math.min(block.days.length - 1, Math.max(0, i)));
        }}
        onPointerLeave={() => setAt(null)}
      >
        {block.days.map((d, i) => (
          <i key={d.day} className={i === (at ?? best) ? "is-on" : undefined} style={{ height: d.size > 0 ? `${Math.max(3, (d.size / most) * 100)}%` : "1px" }} />
        ))}
      </div>
      <p className="lp-days__ends">
        <span>{first?.day}</span>
        {last && last !== first ? <span>{last.day}</span> : null}
      </p>
    </div>
  );
}

function Bars({ block }: { block: BarsBlock }) {
  const most = Math.max(...block.rows.map((r) => r.size), 1);
  return (
    <ul className="lp-bars">
      {block.rows.map((r, i) => (
        <li key={i}>
          <span className="lp-bars__name">{r.to ? <Link href={r.to}>{r.name}</Link> : r.name}</span>
          <span className="lp-bars__value">
            {r.value}
            {r.sub ? <small>{r.sub}</small> : null}
          </span>
          <span className="lp-bars__bar" aria-hidden="true">
            <i style={{ width: `${(r.size / most) * 100}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}

function Body({ id, block }: { id: string; block: AssistantBlock }) {
  switch (block.kind) {
    case "days":
      return <Days block={block} />;
    case "bars":
      return <Bars block={block} />;
    case "table":
      return (
        <div className="lp-table">
          <table>
            <thead>
              <tr>
                {block.columns.map((c) => (
                  <th key={c.label} scope="col" className={c.numeric ? "is-num" : undefined}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.cells.map((cell, j) => (
                    <td key={j} className={block.columns[j]?.numeric ? "is-num" : undefined}>
                      {j === 0 && row.to ? <Link href={row.to}>{cell}</Link> : cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "guide":
      return (
        <div className="lp-guide">
          {block.steps.length ? (
            <ol>
              {block.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ol>
          ) : null}
          <ShowMe card={id} guide={block.guide} />
        </div>
      );
    case "todo":
      return (
        <ul className="lp-todo">
          {block.rows.map((r, i) => (
            <li key={i}>
              <span>
                <strong>{r.title}</strong>
                {r.detail}
              </span>
              {r.guide ? <ShowMe card={`${id}:${i}`} guide={r.guide} /> : null}
            </li>
          ))}
        </ul>
      );
    case "signature":
      return <SignatureCard id={id} block={block} />;
    case "email-setup":
      return <EmailSetupCard id={id} block={block} />;
    case "stats":
      return (
        <dl className="lp-rows">
          {block.rows.map((r) => (
            <div key={r.label} className={r.total ? "is-total" : undefined}>
              <dt>{r.label}</dt>
              <dd>
                {r.change ? <span className="lp-change">{r.change}</span> : null}
                {r.value}
              </dd>
            </div>
          ))}
        </dl>
      );
  }
}

export function Block({ id, block }: { id: string; block: AssistantBlock }) {
  return (
    <section className="lp-block">
      <h3>{block.title}</h3>
      {block.period ? <p className="lp-block__period">{block.period}</p> : null}
      <Body id={id} block={block} />
      {block.note ? <p className="lp-block__note">{block.note}</p> : null}
    </section>
  );
}

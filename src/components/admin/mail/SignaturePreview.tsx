"use client";

import { useState } from "react";

/** The signature as a mail client draws it: white ground, the client's own sans. */
export function SignaturePreview({ html, title }: { html: string; title: string }) {
  const doc = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:4px 16px 16px;background:#ffffff;font-family:Arial,Helvetica,sans-serif">${html}</body></html>`;
  const [height, setHeight] = useState(184);
  return (
    // No scripts or forms. Same origin only so the frame can be sized to what it holds.
    <iframe
      title={title}
      srcDoc={doc}
      sandbox="allow-same-origin"
      style={{ height }}
      onLoad={(event) => {
        const inner = event.currentTarget.contentDocument?.documentElement.scrollHeight;
        if (inner) setHeight(Math.min(Math.max(inner, 96), 640));
      }}
      className="block w-full rounded-xl border border-mist-200 bg-white"
    />
  );
}

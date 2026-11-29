// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck -- A2UI's declaration graph is too large for this app's TypeScript budget.
"use client";

import { useEffect, useRef, useState } from "react";
import { createBinderlessComponentImplementation } from "@a2ui/react";
import type { ComponentContext } from "@a2ui/web_core";
import { Catalog } from "@a2ui/web_core/v1_0";
import { z } from "zod/v3";
import type { ImageRecord } from "@avhomes/contracts";

export const A2UI_AVHOMES_CATALOG_ID = "https://avhomesltd.com/a2ui/catalog/v1.json";

function text(context: ComponentContext, key: string): string {
  const value = context.dataContext.resolveDynamicValue<unknown>(context.componentModel.properties[key]);
  return typeof value === "string" ? value : "";
}

function action(context: ComponentContext, key: string): () => void {
  const value = context.componentModel.properties[key];
  return () => { void context.dispatchAction(value as Record<string, unknown>); };
}

const ActionProposal = createBinderlessComponentImplementation(
  {
    name: "ActionProposal",
    allowedParents: ["Surface"],
    schema: z.object({
      title: z.unknown(),
      summary: z.unknown(),
      details: z.unknown(),
      method: z.unknown(),
      path: z.unknown(),
      actionId: z.unknown(),
      onConfirm: z.unknown(),
      onCancel: z.unknown(),
    }),
  },
  ({ context }) => (
    <section className="a2ui-action-card" aria-label={text(context, "title")}>
      <div className="a2ui-action-card__icon" aria-hidden="true">✓</div>
      <div className="min-w-0 flex-1">
        <h3 className="text-[14px] font-semibold text-plum-950">{text(context, "title")}</h3>
        <p className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-slate-600">{text(context, "summary")}</p>
        <p className="mt-2 truncate font-mono text-[11px] text-slate-400">{text(context, "method")} {text(context, "path")}</p>
        {text(context, "details") ? <details className="mt-3"><summary className="cursor-pointer text-[11px] font-semibold text-wine-700">View exact request</summary><pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-mist-50 p-2 font-mono text-[10px] leading-relaxed text-slate-600">{text(context, "details")}</pre></details> : null}
      </div>
      <div className="mt-4 flex gap-2">
        <button type="button" className="a2ui-primary-button" onClick={action(context, "onConfirm")}>Confirm</button>
        <button type="button" className="a2ui-secondary-button" onClick={action(context, "onCancel")}>Cancel</button>
      </div>
    </section>
  ),
);

const ResultCard = createBinderlessComponentImplementation(
  {
    name: "ResultCard",
    allowedParents: ["Surface"],
    schema: z.object({ title: z.unknown(), status: z.unknown(), body: z.unknown() }),
  },
  ({ context }) => {
    const status = text(context, "status");
    return (
      <section className={`a2ui-result-card a2ui-result-card--${status}`} aria-label={text(context, "title")}>
        <h3 className="text-[14px] font-semibold text-plum-950">{text(context, "title")}</h3>
        {text(context, "body") ? <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words font-sans text-[12px] leading-relaxed text-slate-600">{text(context, "body")}</pre> : null}
      </section>
    );
  },
);

const ListingCard = createBinderlessComponentImplementation(
  {
    name: "ListingCard",
    allowedParents: ["Column", "Card", "List"],
    schema: z.object({ title: z.unknown(), subtitle: z.unknown(), price: z.unknown(), imageUrl: z.unknown(), href: z.unknown() }),
  },
  ({ context }) => (
    <article className="a2ui-listing-card">
      {text(context, "imageUrl") ? <img src={text(context, "imageUrl")} alt="" className="h-32 w-full object-cover" /> : null}
      <div className="p-3">
        <h3 className="text-[14px] font-semibold text-plum-950">{text(context, "title")}</h3>
        <p className="mt-1 text-[12px] text-slate-500">{text(context, "subtitle")}</p>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="text-[13px] font-semibold text-wine-700">{text(context, "price")}</span>
          {text(context, "href") ? <a href={text(context, "href")} className="text-[12px] font-semibold text-wine-700 hover:underline">Open →</a> : null}
        </div>
      </div>
    </article>
  ),
);

interface UploadItem {
  id: string;
  name: string;
  preview: string;
  file?: File;
  status: "pending" | "uploading" | "done" | "error";
  progress: number;
  error?: string;
  retryable?: boolean;
}

class UploadRetryUnsafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadRetryUnsafeError";
  }
}

function uploadImage(file: File, onProgress: (percent: number) => void, signal: AbortSignal): Promise<ImageRecord> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", file);
    form.append("alt", file.name.replace(/\.[^.]+$/, ""));
    const xhr = new XMLHttpRequest();
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      xhr.upload.onprogress = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
    };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const abort = () => { cleanup(); xhr.abort(); reject(new UploadRetryUnsafeError("Upload cancelled. Check your media library before trying again.")); };
    if (signal.aborted) { reject(new UploadRetryUnsafeError("Upload cancelled. Check your media library before trying again.")); return; }
    signal.addEventListener("abort", abort, { once: true });
    xhr.open("POST", "/api/admin/images");
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.timeout = 60_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      cleanup();
      const body = xhr.response as { image?: ImageRecord; detail?: string; error?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300 && body?.image) resolve(body.image);
      else if (xhr.status >= 500 || (xhr.status >= 200 && xhr.status < 300)) {
        reject(new UploadRetryUnsafeError(body?.detail ?? body?.error ?? "The upload outcome is unknown. Check your media library before retrying."));
      } else reject(new Error(body?.detail ?? body?.error ?? `Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => fail(new UploadRetryUnsafeError("The upload outcome is unknown because the connection failed. Check your media library before retrying."));
    xhr.ontimeout = () => fail(new UploadRetryUnsafeError("The upload outcome is unknown because it timed out. Check your media library before retrying."));
    xhr.onabort = () => fail(new UploadRetryUnsafeError("Upload cancelled. Check your media library before trying again."));
    xhr.send(form);
  });
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const MediaUploader = createBinderlessComponentImplementation(
  {
    name: "MediaUploader",
    allowedParents: ["Column", "Card"],
    schema: z.object({ label: z.unknown(), media: z.unknown(), maxFiles: z.unknown(), accept: z.unknown() }),
  },
  ({ context, accessibilityRef }) => {
    const raw = context.componentModel.properties;
    const mediaBinding = raw.media;
    const bindingPath =
      mediaBinding && typeof mediaBinding === "object" && typeof (mediaBinding as { "@path"?: unknown })["@path"] === "string"
        ? (mediaBinding as { "@path": string })["@path"]
        : null;
    const maxFiles = typeof raw.maxFiles === "number" ? Math.max(1, Math.min(40, raw.maxFiles)) : 40;
    const accept = typeof raw.accept === "string" ? raw.accept : "image/*";
    const label = text(context, "label");
    const [urls, setUrls] = useState(() => stringList(context.dataContext.resolveDynamicValue(mediaBinding)));
    const urlsRef = useRef(urls);
    urlsRef.current = urls;
    const [items, setItems] = useState<UploadItem[]>(() =>
      urls.map((url) => ({ id: url, name: url.split("/").pop() ?? "Image", preview: url, status: "done", progress: 100 })),
    );
    const [busy, setBusy] = useState(false);
    const uploadAbort = useRef<AbortController | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const itemsRef = useRef(items);
    itemsRef.current = items;

    useEffect(() => {
      const subscription = context.dataContext.subscribeDynamicValue<unknown>(mediaBinding, (value) => {
        const next = stringList(value);
        urlsRef.current = next;
        setUrls(next);
      });
      return () => subscription.unsubscribe();
    }, [context, mediaBinding]);

    useEffect(() => {
      if (busy) return;
      setItems((current) => {
        const known = new Set(urls);
        const kept = current.filter((item) => item.status !== "done" || known.has(item.preview));
        const missing = urls.filter((url) => !kept.some((item) => item.preview === url));
        return [
          ...kept,
          ...missing.map((url) => ({ id: url, name: url.split("/").pop() ?? "Image", preview: url, status: "done" as const, progress: 100 })),
        ];
      });
    }, [busy, urls]);

    useEffect(() => () => {
      uploadAbort.current?.abort();
      for (const item of itemsRef.current) if (item.file) URL.revokeObjectURL(item.preview);
    }, []);

    function writeMedia(next: string[]) {
      urlsRef.current = next;
      setUrls(next);
      if (bindingPath) context.dataContext.set(bindingPath, next);
    }

    function patchItem(id: string, patch: Partial<UploadItem>) {
      setItems((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    }

    async function upload(item: UploadItem, signal: AbortSignal) {
      if (!item.file) return;
      patchItem(item.id, { status: "uploading", progress: 0, error: undefined, retryable: undefined });
      try {
        const image = await uploadImage(item.file, (progress) => patchItem(item.id, { progress }), signal);
        if (!image.contentType.startsWith("image/")) {
          let cleaned = false;
          try {
            const response = await fetch(`/api/admin/images/${encodeURIComponent(image.id)}`, { method: "DELETE", credentials: "same-origin" });
            cleaned = response.ok;
          } catch {
            cleaned = false;
          }
          throw cleaned
            ? new Error("That file is not a supported image.")
            : new UploadRetryUnsafeError("That file is not a supported image, and the uploaded copy could not be removed. Check your media library before retrying.");
        }
        patchItem(item.id, { status: "done", progress: 100, preview: image.url, name: image.alt || item.name });
        URL.revokeObjectURL(item.preview);
        writeMedia([...new Set([...urlsRef.current, image.url])].slice(0, maxFiles));
      } catch (error) {
        patchItem(item.id, {
          status: "error",
          error: error instanceof Error ? error.message : "Upload failed.",
          retryable: !(error instanceof UploadRetryUnsafeError),
        });
      }
    }

    async function retryUpload(item: UploadItem) {
      if (busy || !item.file) return;
      const controller = new AbortController();
      uploadAbort.current = controller;
      setBusy(true);
      try {
        await upload(item, controller.signal);
      } finally {
        if (uploadAbort.current === controller) uploadAbort.current = null;
        setBusy(false);
      }
    }

    async function addFiles(files: File[]) {
      if (busy) return;
      const room = maxFiles - urlsRef.current.length;
      if (files.length > room) setNotice(`You can add ${Math.max(0, room)} more image${room === 1 ? "" : "s"}.`);
      const accepted: UploadItem[] = [];
      for (const file of files.slice(0, Math.max(0, room))) {
        if (file.size > 12 * 1024 * 1024 || !file.type.startsWith("image/") || !accept.split(",").includes(file.type)) {
          setNotice("Use a supported image under 12 MB.");
          continue;
        }
        accepted.push({ id: crypto.randomUUID(), name: file.name, preview: URL.createObjectURL(file), file, status: "pending", progress: 0 });
      }
      if (accepted.length === 0) return;
      setItems((current) => [...current, ...accepted]);
      const controller = new AbortController();
      uploadAbort.current = controller;
      setBusy(true);
      try {
        for (const item of accepted) await upload(item, controller.signal);
      } finally {
        if (uploadAbort.current === controller) uploadAbort.current = null;
        setBusy(false);
        if (inputRef.current) inputRef.current.value = "";
      }
    }

    function remove(item: UploadItem) {
      if (item.file) URL.revokeObjectURL(item.preview);
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      if (item.status === "done") writeMedia(urlsRef.current.filter((url) => url !== item.preview));
    }

    return (
      <div ref={accessibilityRef} className="a2ui-uploader" aria-label={label}>
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12px] font-semibold text-plum-950">{label}</span>
          <span className="text-[11px] text-slate-400">{urls.length}/{maxFiles}</span>
        </div>
        <input ref={inputRef} type="file" multiple accept={accept} className="sr-only" onChange={(event) => void addFiles(Array.from(event.target.files ?? []))} />
        <button type="button" className="a2ui-uploader__pick" onClick={() => inputRef.current?.click()} disabled={busy || urls.length >= maxFiles}>{busy ? "Uploading…" : "Choose images"}</button>
        {notice ? <p className="mt-2 text-[11px] text-red-600">{notice}</p> : null}
        <div className="mt-3 grid gap-2">
          {items.map((item) => (
            <div key={item.id} className="a2ui-uploader__row">
              <img src={item.preview} alt="" className="h-12 w-12 rounded-lg object-cover" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium text-plum-950">{item.name}</p>
                {item.status === "uploading" ? <div className="mt-1 h-1 overflow-hidden rounded bg-mist-200"><div className="h-full bg-wine-600" style={{ width: `${item.progress}%` }} /></div> : item.status === "error" ? <div className="mt-1 text-[11px] text-red-600"><p>{item.error}</p>{item.retryable === false ? <a className="font-semibold underline" href="/admin/images">Check media library</a> : null}</div> : <p className="mt-1 text-[11px] text-slate-400">{item.status === "done" ? "Uploaded" : "Waiting"}</p>}
              </div>
              {item.status === "error" && item.file && item.retryable !== false ? <button type="button" className="text-[11px] font-semibold text-wine-700" disabled={busy} onClick={() => void retryUpload(item)}>Retry</button> : null}
              <button type="button" aria-label={`Remove ${item.name}`} className="text-[11px] text-slate-400 hover:text-red-600 disabled:opacity-40" disabled={item.status === "pending" || item.status === "uploading"} onClick={() => remove(item)}>Remove</button>
            </div>
          ))}
        </div>
      </div>
    );
  },
);

export const assistantCatalog = new Catalog(A2UI_AVHOMES_CATALOG_ID, "1.0", [
  ActionProposal,
  MediaUploader,
  ResultCard,
  ListingCard,
]);

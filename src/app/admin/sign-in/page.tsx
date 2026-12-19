"use client";

import { useEffect, useState } from "react";
import type { AuthUser } from "@avhomes/contracts";
import { ApiError, api } from "@/lib/admin/client";
import { homeFor } from "@/components/admin/nav";
import { useAsync } from "@/lib/admin/hooks";
import { Button, Card, ErrorNote, Field, Spinner, inputClass } from "@/components/admin/ui";

interface DoorStatus {
  door: "clerk" | "password";
  clerkPublishableKey: string;
  clerkUnavailableReason: string;
  /**
   * Whether the server will mail a reset code. Added with the dated rule in
   * `packages/identity/src/routes/doors.ts` (2026-12-19): a reset needs working
   * mail, mail is optional here, and a "Forgot password?" link that can only ever
   * strand somebody waiting for an email is worse than no link.
   */
  mailResetAvailable: boolean;
}

/**
 * The sign-in screen.
 *
 * It asks the SERVER which door is live rather than reading a build-time
 * publishable key. That matters because the key bakes into the browser bundle at
 * build time, so a screen that decided from it alone would need a redeploy to
 * notice a dashboard change, and the symptom would be a blank form.
 */
export default function SignInPage() {
  const { data, error, loading, reload } = useAsync<DoorStatus>(
    (signal) => api.get<DoorStatus>("/auth/door", signal),
    [],
  );

  return (
    /* `svh`, not `vh`, and the vertical pad is part of the same fix. `100vh` is
       the LARGE viewport, which includes the space a mobile browser's URL bar is
       currently occupying, so the card centres against a box taller than the
       screen and sits low. On a 360x640 Android with the chrome showing that put
       the submit button of the claim variant, which draws a third field, below
       the fold on a page that looks like it fits. `svh` measures what is
       actually visible, and the padding gives the taller form somewhere to
       scroll instead of clipping the centring. */
    <div className="grid min-h-[100svh] place-items-center px-6 py-8">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <p className="text-xl font-bold tracking-tight text-plum-950">AVHomes</p>
          <p className="mt-1 text-sm text-muted-foreground">Sign in to the admin</p>
        </div>

        {loading && <Spinner />}
        {error && <ErrorNote error={error} onRetry={reload} />}
        {data?.door === "password" && (
          <PasswordDoor reason={data.clerkUnavailableReason} mailReset={data.mailResetAvailable} />
        )}
        {data?.door === "clerk" && <ClerkDoor />}
      </div>
    </div>
  );
}

/** The quiet full-width control under a submit button: swap mode, or get out. */
const SWAP_CLASS =
  "flex min-h-11 w-full items-center justify-center rounded-lg text-center text-[13px] text-muted-foreground underline underline-offset-2 transition-colors hover:bg-mist-50 sm:min-h-0 sm:py-1 sm:text-xs";

/**
 * Three modes, one form.
 *
 * `claim` and `reset` are the same two steps — prove the inbox with a mailed code,
 * then set the password — so they share `step`, the countdown and the code field.
 * What differs is which route mails the code and what the button promises, which is
 * worth three labels and not worth a second 200-line form.
 *
 * `reset` is only reachable when the server says it can mail (see the dated rule on
 * `DoorStatus.mailResetAvailable`), because the alternative is a form that accepts
 * an address and then waits forever for an email that was never sent.
 */
function PasswordDoor({ reason, mailReset }: { reason: string; mailReset: boolean }) {
  const [mode, setMode] = useState<"login" | "claim" | "reset">("login");
  /* The claim is two steps: prove the inbox, then set the password. The invite
     link carries nothing, so without the code whoever typed the invited address
     first would get the account. */
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [resend, setResend] = useState({ at: 0, span: 0 });

  const inFlow = mode !== "login";
  const asking = inFlow && step === "email";
  const codeStep = inFlow && step === "code";
  const now = useNow(codeStep);
  // Clamped, because `now` can be a tick stale when the step first appears.
  const waitSeconds = Math.min(resend.span, Math.max(0, Math.ceil((resend.at - now) / 1000)));
  /* The one sentence the two flows cannot share at the email step, and the one
     word the submit button cannot share at the last. */
  const sentTo =
    mode === "reset"
      ? "The address on your account. We will email it a 6-digit code."
      : "The address your invite went to. We will email it a 6-digit code.";
  const action = asking ? "Send code" : mode === "reset" ? "Set new password" : "Accept invite";

  function fail(err: unknown) {
    setError(err instanceof ApiError ? err : new ApiError(0, { error: "upstream_failed", detail: String(err) }));
  }

  async function sendCode() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ resendAfter: number }>(
        mode === "reset" ? "/auth/password/reset/code" : "/auth/password/claim/code",
        { email },
      );
      setResend({ at: Date.now() + res.resendAfter * 1000, span: res.resendAfter });
      setStep("code");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (asking) return void sendCode();
    setBusy(true);
    setError(null);
    try {
      let res: { user: AuthUser };
      if (mode === "login") {
        res = await api.post<{ user: AuthUser }>("/auth/password/login", { email, password });
      } else if (mode === "reset") {
        res = await api.post<{ user: AuthUser }>("/auth/password/reset", { email, code, password });
      } else {
        res = await api.post<{ user: AuthUser }>("/auth/password/claim", {
          email,
          code,
          password,
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        });
      }
      // Not "/admin". The dashboard needs the `analytics` domain, so an editor
      // sent there signs in and lands on a screen whose own API refuses them.
      // The response already carries the role, so the destination is known
      // before the navigation rather than after it.
      // A FULL navigation, not router.push. The session cookie just changed and
      // the shell stays mounted across a client-side route change, so its
      // useSession effect would never re-run and the app would render the old
      // identity.
      window.location.href = homeFor(res.user.role);
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  }

  return (
    <Card>
      <form onSubmit={submit} className="space-y-4">
        {codeStep ? (
          <div className="rounded-xl border border-wine-100 bg-wine-50 p-3 text-[13px] leading-relaxed text-wine-700">
            <p>
              If <span className="font-semibold [overflow-wrap:anywhere]">{email}</span> has{" "}
              {mode === "reset" ? "an account" : "an invite"}, a 6-digit code is on its way. It lasts 10
              minutes.
            </p>
            <button
              type="button"
              className="mt-1 text-xs underline underline-offset-2"
              onClick={() => {
                setStep("email");
                setCode("");
                setError(null);
              }}
            >
              Use a different email
            </button>
          </div>
        ) : (
          <Field label="Email" hint={asking ? sentTo : undefined}>
            <input
              className={inputClass}
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
        )}

        {codeStep && (
          <>
            <Field label="Code" hint="The 6 digits from the email.">
              <input
                className={`${inputClass} text-center font-mono text-lg tracking-[0.5em]`}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              />
            </Field>
            {mode === "claim" && (
              <Field label="Your name" hint="Shown on the listings and posts you publish.">
                <input
                  className={inputClass}
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </Field>
            )}
          </>
        )}

        {!asking && (
          <Field
            label="Password"
            hint={inFlow ? "At least 12 characters. Length is the only rule." : undefined}
          >
            <input
              className={inputClass}
              type="password"
              autoComplete={inFlow ? "new-password" : "current-password"}
              required
              minLength={inFlow ? 12 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        )}

        {error && <ErrorNote error={error} />}

        <Button type="submit" disabled={busy || (codeStep && code.length !== 6)} className="w-full">
          {busy ? "Working" : mode === "login" ? "Sign in" : action}
        </Button>

        {codeStep && (
          <Button
            variant="ghost"
            className="w-full"
            disabled={busy || waitSeconds > 0}
            onClick={() => void sendCode()}
          >
            {waitSeconds > 0 ? `Resend code in ${waitSeconds}s` : "Resend code"}
          </Button>
        )}

        {/* A real box, not an underlined run of text. These are the only routes to
            the invite-acceptance and password-reset flows, which is how every new
            colleague first reaches the console and how a locked-out one gets back, and
            as a bare 12px line the hit box was about 16px tall on the sparsest screen
            in the product. They keep the underline, because with no border at rest
            that is the only thing saying it is a control, and they keep their quieter
            12px size from `sm` up where a mouse is already accurate.

            "Forgot password?" is drawn only when the server can mail a code — the
            dated rule (2026-12-19) in `packages/identity/src/routes/doors.ts`. */}
        {mode === "login" ? (
          <>
            {mailReset && (
              <button
                type="button"
                className={SWAP_CLASS}
                onClick={() => {
                  setMode("reset");
                  setStep("email");
                  setCode("");
                  setError(null);
                }}
              >
                Forgot password?
              </button>
            )}
            <button
              type="button"
              className={SWAP_CLASS}
              onClick={() => {
                setMode("claim");
                setStep("email");
                setCode("");
                setError(null);
              }}
            >
              I have an invite and no password yet
            </button>
          </>
        ) : (
          <button
            type="button"
            className={SWAP_CLASS}
            onClick={() => {
              setMode("login");
              setStep("email");
              setCode("");
              setError(null);
            }}
          >
            Back to sign in
          </button>
        )}
      </form>

      {reason && (
        <p className="mt-5 border-t border-mist-200 pt-4 text-xs text-muted-foreground">
          Single sign-on is off: {reason}
        </p>
      )}
    </Card>
  );
}

/** The clock, ticking once a second while `running`, for the resend countdown. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  return now;
}

/**
 * The Clerk door.
 *
 * Clerk's own component tree is not installed in this build. The exchange route
 * is live and tested; what is missing is only the widget that produces a token.
 * Saying so plainly beats rendering an empty box, because the person meeting
 * this screen needs to know whether to wait or to change configuration.
 *
 * TODO(test): once @clerk/nextjs is added, cover the exchange against a fake
 * verifier through the real createApp().
 */
function ClerkDoor() {
  return (
    <Card>
      <p className="text-sm font-semibold text-plum-950">Single sign-on is configured</p>
      <p className="mt-2 text-sm text-muted-foreground">
        The server is ready to exchange a Clerk token for a session. The sign-in widget is not part of
        this build yet, so install <code className="font-mono text-xs">@clerk/nextjs</code>, mount its
        provider here, and post the session token to
        <code className="ml-1 font-mono text-xs">/api/auth/clerk/exchange</code>.
      </p>
      <p className="mt-3 text-xs text-muted-foreground">
        To sign in with a password instead, unset CLERK_SECRET_KEY and redeploy.
      </p>
    </Card>
  );
}

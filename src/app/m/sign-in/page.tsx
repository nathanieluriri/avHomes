"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { AuthUser } from "@avhomes/contracts";
import {
  AuthDoor,
  DoorTitle,
  Passport,
  PasswordInput,
} from "@/components/marketer/account/AuthFrame";
import { ErrorNote, Field, PrimaryButton, inputCls } from "@/components/marketer/ui";
import { ApiError, api } from "@/lib/admin/client";
import { useAsync } from "@/lib/admin/hooks";
import {
  firstName,
  forgetAccount,
  maskEmail,
  rememberAccount,
  useLastAccount,
} from "@/lib/marketer/last-account";

/** The only two fields of `/auth/door` this door reads. */
interface DoorStatus {
  door: "clerk" | "password";
  mailResetAvailable: boolean;
}

/**
 * The marketer's own door.
 *
 * Separate from the console's on purpose: which door the console uses is a
 * deployment setting, and a marketer has to be able to get in either way.
 *
 * Two shapes, one screen. A phone that has signed somebody in before opens as
 * their passport with one field under it; a fresh phone gets the ordinary two
 * field form. The difference is a keyboard saving, never a security one: the
 * password is asked for every time and the cookie is still the only thing the
 * server trusts.
 *
 * "Forgot password?" opens the third flow: the address, a mailed 6-digit code, a
 * new password. It is drawn ONLY while the server says it can mail — the dated
 * rule (2026-12-19) in `packages/identity/src/routes/doors.ts`. A marketer with a
 * forgotten password and a deployment with no mailbox is the case that rule
 * exists for: the link would take an address, promise an email, and deliver
 * nothing, which is a worse door than the honest one that says ask your admin.
 *
 * Partners do not come through here. They sign in at /admin, whose password door
 * runs the same two routes against the same accounts.
 */
export default function SignInPage() {
  const router = useRouter();
  const last = useLastAccount();
  /* Asked of the server rather than assumed, because the mailbox is chosen in
     Settings and can change between deploys. One public read, on a screen that
     already makes none, and it is the same read the console's door makes. */
  const { data: door } = useAsync<DoorStatus>(
    (signal) => api.get<DoorStatus>("/auth/door", signal),
    [],
  );
  const mailReset = door?.mailResetAvailable === true;

  const [mode, setMode] = useState<"sign-in" | "reset">("sign-in");
  const [step, setStep] = useState<"email" | "code">("email");
  const [typed, setTyped] = useState("");
  const [resetEmail, setResetEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [resend, setResend] = useState({ at: 0, span: 0 });
  const now = useNow(mode === "reset" && step === "code");
  const waitSeconds = Math.min(resend.span, Math.max(0, Math.ceil((resend.at - now) / 1000)));

  /* Derived, not synced. `last` is null on the server and until the client has
     read storage, so an effect copying it into state would render the field
     empty and then fill it, and would fight anything typed in between. */
  const known = last !== null;
  const email = known ? last.email : typed;
  const asking = mode === "reset" && step === "email";
  const codeStep = mode === "reset" && step === "code";
  const resetReady = asking
    ? resetEmail.trim() !== ""
    : code.length === 6 && password.length >= 12;
  const ready = mode === "sign-in" ? email.trim() !== "" && password !== "" : resetReady;

  function fail(err: unknown) {
    setError(
      err instanceof ApiError
        ? err
        : new ApiError(0, { error: "upstream_failed", detail: String(err) }),
    );
  }

  async function signIn() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const { user } = await api.post<{ user: AuthUser }>("/public/marketing/sign-in", {
        email: email.trim(),
        password,
      });
      rememberAccount({ name: user.displayName || email.trim(), email: user.email || email.trim() });
      router.replace("/m");
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  }

  async function sendCode() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ resendAfter: number }>("/auth/password/reset/code", {
        email: resetEmail.trim(),
      });
      setResend({ at: Date.now() + res.resendAfter * 1000, span: res.resendAfter });
      setStep("code");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function finishReset() {
    setBusy(true);
    setError(null);
    try {
      await api.post<{ user: AuthUser }>("/auth/password/reset", {
        email: resetEmail.trim(),
        code,
        password,
      });
      /* Same tail as `signIn` above, and for the same reason. The reset minted a
         session cookie and ended every OTHER device's, and the app shell is not
         mounted on this door — AuthDoor is deliberately flat — so the navigation
         ahead of it boots the shell and reads the new cookie from scratch. */
      router.replace("/m");
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  }

  function retry() {
    if (mode === "sign-in") void signIn();
    else if (asking) void sendCode();
    else void finishReset();
  }

  function startReset() {
    // Seeded from the remembered address, but into its own state: the passport
    // shape has no email field to type into, and forgetting the account to get one
    // would punish a marketer who only came here for a password.
    setMode("reset");
    setStep("email");
    setResetEmail(last?.email ?? typed);
    setCode("");
    setPassword("");
    setError(null);
  }

  function backToSignIn() {
    setMode("sign-in");
    setStep("email");
    setCode("");
    setPassword("");
    setError(null);
    setBusy(false);
  }

  const head =
    mode === "reset" ? (
      <DoorTitle
        title={asking ? "Reset your password" : "Check your email"}
        hint={
          asking
            ? "Give us the address on your account and we will email you a 6-digit code."
            : `If ${maskEmail(resetEmail.trim())} has an account, a code is on its way. It lasts 10 minutes.`
        }
      />
    ) : known ? (
      <Passport
        name={firstName(last.name) || last.email}
        email={maskEmail(last.email)}
        onForget={useAnotherAccount}
      />
    ) : (
      <DoorTitle title="Welcome back" hint="Sign in to see your money, your buyers and your team." />
    );

  return (
    <AuthDoor
      head={head}
      foot={
        mode === "reset" ? (
          <p className="text-center text-[14.5px] text-m-muted">
            Remembered it?{" "}
            <button type="button" onClick={backToSignIn} className="m-tap m-link font-semibold">
              Back to sign in
            </button>
          </p>
        ) : (
          <p className="text-center text-[14.5px] text-m-muted">
            No account yet?{" "}
            <Link href="/m/join" className="m-tap m-link font-semibold">
              Join AV Homes
            </Link>
            {mailReset && (
              <>
                {" · "}
                <button type="button" onClick={startReset} className="m-tap m-link font-semibold">
                  Forgot password?
                </button>
              </>
            )}
          </p>
        )
      }
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) retry();
        }}
      >
        {mode === "sign-in" && !known && (
          <Field label="Email">
            <input
              type="email"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="email"
              autoCapitalize="off"
              placeholder="you@example.com"
              className={inputCls}
            />
          </Field>
        )}

        {asking && (
          <Field label="Email" hint="The address on your account.">
            <input
              type="email"
              value={resetEmail}
              onChange={(event) => setResetEmail(event.target.value)}
              autoComplete="email"
              autoCapitalize="off"
              placeholder="you@example.com"
              className={inputCls}
            />
          </Field>
        )}

        {codeStep && (
          <Field label="Code" hint="The 6 digits from the email.">
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              className={`${inputCls} text-center font-mono text-lg tracking-[0.5em]`}
            />
          </Field>
        )}

        {(mode === "sign-in" || codeStep) && (
          <Field label="Password" as="group" hint={codeStep ? "At least 12 characters." : undefined}>
            <PasswordInput
              value={password}
              onChange={setPassword}
              autoComplete={codeStep ? "new-password" : "current-password"}
              placeholder={codeStep ? "Type a new password" : "Enter your password"}
            />
          </Field>
        )}

        {error && <ErrorNote error={error} onRetry={retry} />}

        <PrimaryButton type="submit" busy={busy} disabled={!ready}>
          {mode === "sign-in" ? "Sign in" : asking ? "Send code" : "Set new password"}
        </PrimaryButton>

        {codeStep && (
          <button
            type="button"
            onClick={() => void sendCode()}
            disabled={busy || waitSeconds > 0}
            className="m-tap m-link w-full text-center text-[14px] disabled:opacity-50"
          >
            {waitSeconds > 0 ? `Resend code in ${waitSeconds}s` : "Send the code again"}
          </button>
        )}
      </form>
    </AuthDoor>
  );

  function useAnotherAccount() {
    forgetAccount();
    setTyped("");
    setPassword("");
    setError(null);
  }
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

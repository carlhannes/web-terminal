import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, KeyRound } from "lucide-react";

import {
  PasskeyError,
  authorizeKey,
  createPasskey,
  passkeysAvailable,
  signedInUser,
} from "@/lib/passkey";

export const Route = createFileRoute("/keys")({
  head: () => ({ meta: [{ title: "Keys — Web Terminal" }] }),
  component: KeysPage,
  ssr: false,
});

const inputClass =
  // text-base = 16px: below 16px iOS Safari auto-zooms the page on input focus.
  "w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-base text-foreground outline-none focus:border-ring";
const buttonClass =
  "rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";

type Outcome = { ok: boolean; text: string } | null;

/** Run `work`, and turn how it went into words. */
async function attempt(work: () => Promise<void>, done: string): Promise<Outcome> {
  try {
    await work();
    return { ok: true, text: done };
  } catch (err) {
    return { ok: false, text: err instanceof PasskeyError ? err.message : "That did not work." };
  }
}

function Result({ outcome }: { outcome: Outcome }) {
  if (!outcome) return null;
  return (
    <p role="status" className={`text-xs ${outcome.ok ? "text-foreground" : "text-destructive"}`}>
      {outcome.text}
    </p>
  );
}

/** Ways to sign in without the password: a passkey for this site, and keys for plain ssh. */
function KeysPage() {
  const navigate = useNavigate();
  const [user, setUser] = useState<string | null>(null);

  useEffect(() => {
    // Not signed in, or no gateway to ask: the sign-in page says which.
    void signedInUser()
      .catch(() => null)
      .then((name) => {
        if (name) setUser(name);
        else void navigate({ to: "/login" });
      });
  }, [navigate]);

  if (!user) return null;
  return (
    <div className="mx-auto flex min-h-screen max-w-xl flex-col gap-6 bg-background px-4 py-8 text-foreground">
      <Link to="/app" className="flex items-center gap-1 text-xs text-muted-foreground">
        <ArrowLeft size={12} /> back to the terminal
      </Link>
      <h1 className="flex items-center gap-2 text-base font-semibold tracking-tight">
        <KeyRound size={18} /> Keys for {user}
      </h1>
      <PasskeySection user={user} />
      <PublicKeySection />
    </div>
  );
}

function PasskeySection({ user }: { user: string }) {
  const [name, setName] = useState("passkey");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setOutcome(
      await attempt(
        () => createPasskey(user, name),
        "Saved. Next time, choose “Sign in with a passkey” on the sign-in page.",
      ),
    );
    setBusy(false);
  }

  return (
    <section className="rounded-lg border border-border bg-card p-5">
      <h2 className="mb-1 text-sm font-medium">Sign in here with a passkey</h2>
      <p className="mb-4 text-xs text-muted-foreground">
        A passkey lives in your phone, your computer or your password manager and signs you in with
        a fingerprint, a face or a PIN. Its public key is added to your{" "}
        <code>~/.ssh/authorized_keys</code> on the host, which checks every sign-in itself. Make one
        in each place you keep passkeys.
      </p>
      {passkeysAvailable() ? (
        <form onSubmit={onSubmit} className="flex flex-col gap-3">
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">
              A name for it in authorized_keys, like phone or bitwarden
            </span>
            <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
          </label>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className={`self-start ${buttonClass}`}
          >
            {busy ? "Waiting for the passkey…" : "Make a passkey"}
          </button>
          <Result outcome={outcome} />
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">
          Passkeys need this page to be open over HTTPS on a host name (or on localhost): not on an
          IP address, and not past a certificate warning.
        </p>
      )}
    </section>
  );
}

function PublicKeySection() {
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const result = await attempt(
      () => authorizeKey(line),
      "Saved. That key can now log in with ssh.",
    );
    if (result?.ok) setLine("");
    setOutcome(result);
    setBusy(false);
  }

  return (
    <section className="rounded-lg border border-border bg-card p-5">
      <h2 className="mb-1 text-sm font-medium">Let a computer log in with ssh</h2>
      <p className="mb-4 text-xs text-muted-foreground">
        Paste a public key, such as the contents of <code>~/.ssh/id_ed25519.pub</code> on your
        computer, to add it to your <code>~/.ssh/authorized_keys</code> on the host. That computer
        can then use <code>ssh</code> without the password. It does not sign you in on this page:
        that takes the private key, which a web page cannot read.
      </p>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <label className="block">
          <span className="mb-1 block text-xs text-muted-foreground">Public key</span>
          <textarea
            value={line}
            onChange={(e) => setLine(e.target.value)}
            rows={3}
            placeholder="ssh-ed25519 AAAA… me@laptop"
            className={`${inputClass} break-all`}
          />
        </label>
        <button
          type="submit"
          disabled={busy || !line.trim()}
          className={`self-start ${buttonClass}`}
        >
          {busy ? "Saving…" : "Add the key"}
        </button>
        <Result outcome={outcome} />
      </form>
    </section>
  );
}

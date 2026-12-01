import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import AuthShell from "../../components/auth/AuthShell";
import Field from "../../components/auth/Field";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../lib/api";

/* Accepting a support seat. The invitation token is single-use, expires after
   72 hours and is hashed on the server. A representative creates their own
   password; an existing personal account is linked only with that account's
   own password. */

export default function AcceptInvite() {
  const [params] = useSearchParams();
  const token = params.get("token") || "";
  const navigate = useNavigate();
  const { refresh } = useAuth();
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ fullName: "", password: "", confirmPassword: "" });

  useEffect(() => {
    if (!token) {
      setError("This invitation link is missing its token. Ask the business owner to send a new invitation.");
      return;
    }
    api(`/staff/invite/${encodeURIComponent(token)}`)
      .then((data) => {
        setInvite(data.invite);
        setForm((current) => ({ ...current, fullName: data.invite.fullName || "" }));
      })
      .catch((err) => setError(err.message));
  }, [token]);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (form.password !== form.confirmPassword) throw new Error("Passwords do not match.");
      const result = await api(`/staff/invite/${encodeURIComponent(token)}/accept`, {
        method: "POST",
        body: { password: form.password, fullName: form.fullName },
      });
      setNotice(result.message || "Your support account is ready.");
      await refresh();
      navigate("/dashboard");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Join the support team"
      intro={
        invite
          ? `You have been invited to support ${invite.businessName} on SBD Solutions as ${
              invite.role === "manager" ? "a support manager" : "a support agent"
            }. Create your own password to sign in independently.`
          : "Checking your invitation…"
      }
      footer={<span>Already have an account? <a href="/login">Sign in</a></span>}
    >
      {error ? <div className="form-alert form-alert--error" role="alert">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      {invite ? (
        <form className="auth-form" onSubmit={submit} noValidate>
          <div className="form-alert form-alert--info">
            Invitation for <strong>{invite.email}</strong>
            {invite.hasAccount ? " — an account already exists for this email. Enter that account's password to link it." : ""}
            <br />
            Expires {new Date(invite.expiresAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
          </div>

          <Field label="Your full name" htmlFor="inviteName">
            <input
              id="inviteName"
              value={form.fullName}
              onChange={(event) => setForm({ ...form, fullName: event.target.value })}
              autoComplete="name"
            />
          </Field>
          <Field label={invite.hasAccount ? "Existing account password" : "Create a password"} htmlFor="invitePassword">
            <input
              id="invitePassword"
              type="password"
              autoComplete={invite.hasAccount ? "current-password" : "new-password"}
              value={form.password}
              onChange={(event) => setForm({ ...form, password: event.target.value })}
              required
            />
          </Field>
          <Field label="Confirm password" htmlFor="inviteConfirm">
            <input
              id="inviteConfirm"
              type="password"
              autoComplete="new-password"
              value={form.confirmPassword}
              onChange={(event) => setForm({ ...form, confirmPassword: event.target.value })}
              required
            />
          </Field>
          <p className="panel-note">Use at least 8 characters, including one letter and one number.</p>

          <button className="btn btn--primary btn--block" type="submit" disabled={busy}>
            {busy ? "Joining…" : "Join the support team"}
          </button>
        </form>
      ) : null}
    </AuthShell>
  );
}

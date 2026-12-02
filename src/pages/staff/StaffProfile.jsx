import { useState } from "react";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../lib/api";

const PERMISSION_LABEL = {
  canViewAllQueue: "Whole support queue",
  canResolve: "Resolve conversations",
  canAssign: "Assign conversations",
  canManageStaff: "Team management",
  canEraseData: "Customer data erasure",
};

/* A representative's own account settings. Profile and password are the same
   account endpoints every signed-in user uses, so there is one password policy
   and one hashing path. Only this account's own row can be updated: the server
   never accepts an account id from the browser. */
export default function StaffProfile({ context }) {
  const { user, setUser } = useAuth();
  const [profile, setProfile] = useState({
    fullName: user?.fullName || "",
    email: user?.email || "",
    phone: user?.phone || "",
    country: user?.country || "",
  });
  const [profileNotice, setProfileNotice] = useState("");
  const [profileError, setProfileError] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);

  const [passwords, setPasswords] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [passwordNotice, setPasswordNotice] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);

  const update = (key) => (event) => setProfile((current) => ({ ...current, [key]: event.target.value }));

  async function saveProfile(event) {
    event.preventDefault();
    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      const data = await api("/auth/profile", {
        method: "PATCH",
        body: {
          fullName: profile.fullName,
          phone: profile.phone,
          country: profile.country,
          email: profile.email,
          businessName: user?.businessName || "",
        },
      });
      setUser(data.user);
      setProfileNotice(data.message);
    } catch (err) {
      setProfileError(err.message);
    } finally {
      setProfileBusy(false);
    }
  }

  async function savePassword(event) {
    event.preventDefault();
    setPasswordBusy(true);
    setPasswordError("");
    setPasswordNotice("");
    try {
      const data = await api("/auth/password", { method: "PATCH", body: passwords });
      setPasswords({ currentPassword: "", newPassword: "", confirmPassword: "" });
      setPasswordNotice(data.message);
    } catch (err) {
      setPasswordError(err.message);
    } finally {
      setPasswordBusy(false);
    }
  }

  const permissions = context?.permissions || {};

  return (
    <div className="dash-stack">
      <section className="panel panel--form">
        <div className="panel-head">
          <h2>Your profile</h2>
          <p>These details identify you in the support inbox. Only you can change them.</p>
        </div>
        {profileError ? <div className="form-alert form-alert--error">{profileError}</div> : null}
        {profileNotice ? <div className="form-alert form-alert--ok">{profileNotice}</div> : null}

        <form className="dash-form" onSubmit={saveProfile}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="staffName">Full name</label>
              <input id="staffName" value={profile.fullName} onChange={update("fullName")} required />
            </div>
            <div className="field">
              <label htmlFor="staffEmail">Email address</label>
              <input id="staffEmail" type="email" value={profile.email} readOnly />
              <small className="panel-note">Ask the business owner to re-invite you if your address changes.</small>
            </div>
            <div className="field">
              <label htmlFor="staffPhone">Phone number</label>
              <input id="staffPhone" value={profile.phone} onChange={update("phone")} />
            </div>
            <div className="field">
              <label htmlFor="staffCountry">Country</label>
              <input id="staffCountry" value={profile.country} onChange={update("country")} />
            </div>
          </div>
          <button className="btn btn--primary" type="submit" disabled={profileBusy}>
            {profileBusy ? "Saving…" : "Save profile"}
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Your seat</h2>
          <p>Your role and permissions are set by the business owner.</p>
        </div>
        <dl className="admin-facts">
          <div>
            <dt>Business</dt>
            <dd>{context?.businessName || "Your business"}</dd>
          </div>
          <div>
            <dt>Role</dt>
            <dd>{context?.staff?.role === "manager" ? "Support manager" : "Support agent"}</dd>
          </div>
        </dl>
        <div className="staff-perm-list">
          {Object.entries(PERMISSION_LABEL).map(([key, label]) => (
            <span key={key} className={`badge${permissions[key] ? "" : " badge--muted"}`}>
              {permissions[key] ? "✓ " : "– "}
              {label}
            </span>
          ))}
        </div>
        <p className="panel-note">
          Permissions are enforced by the server. If you need a capability you do not have, ask the business owner
          to update your seat.
        </p>
      </section>

      <section className="panel panel--form">
        <div className="panel-head">
          <h2>Password</h2>
          <p>Use at least 8 characters with a letter and a number.</p>
        </div>
        {passwordError ? <div className="form-alert form-alert--error">{passwordError}</div> : null}
        {passwordNotice ? <div className="form-alert form-alert--ok">{passwordNotice}</div> : null}

        <form className="dash-form" onSubmit={savePassword}>
          <div className="field">
            <label htmlFor="staffCurrentPassword">Current password</label>
            <input
              id="staffCurrentPassword"
              type="password"
              autoComplete="current-password"
              value={passwords.currentPassword}
              onChange={(event) => setPasswords({ ...passwords, currentPassword: event.target.value })}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="staffNewPassword">New password</label>
            <input
              id="staffNewPassword"
              type="password"
              autoComplete="new-password"
              value={passwords.newPassword}
              onChange={(event) => setPasswords({ ...passwords, newPassword: event.target.value })}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="staffConfirmPassword">Confirm new password</label>
            <input
              id="staffConfirmPassword"
              type="password"
              autoComplete="new-password"
              value={passwords.confirmPassword}
              onChange={(event) => setPasswords({ ...passwords, confirmPassword: event.target.value })}
              required
            />
          </div>
          <button className="btn btn--primary" type="submit" disabled={passwordBusy}>
            {passwordBusy ? "Saving…" : "Update password"}
          </button>
        </form>
      </section>
    </div>
  );
}

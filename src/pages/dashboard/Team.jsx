import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";

/* Business owner's support team.
 *
 * Seats are limited by the Website AI plan and enforced on the server; this
 * page only explains the limit. Staff records are never deleted by a plan
 * change, and the owner can always see invited, active and inactive people.
 */

const PERMISSIONS = [
  { key: "canViewAllQueue", label: "See and handle the whole support queue" },
  { key: "canResolve", label: "Mark conversations resolved" },
  { key: "canAssign", label: "Assign conversations to staff" },
  { key: "canManageStaff", label: "Manage the support team (managers only)" },
  { key: "canEraseData", label: "Erase customer conversation data (managers only)" },
];

const WHEN = (value) =>
  value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—";

const STATUS_LABEL = { active: "Active", invited: "Invited", inactive: "Inactive" };

const emptyInvite = { email: "", fullName: "", role: "agent", permissions: {} };

const ROLE_OPTIONS = [
  { value: "agent", label: "Agent", note: "Assigned and waiting conversations" },
  { value: "manager", label: "Manager", note: "Whole queue, assignments, team" },
];

/* A dashboard-styled role picker.

   The native <select> looked like a raw browser control inside the staff table
   and its option list was painted by the OS, so it could not be styled or kept
   above the table. This renders the trigger as a normal dashboard control and
   the menu in a fixed layer, so the table's horizontal scroll container cannot
   clip it. Keyboard: Enter/Space/ArrowDown open, arrows move, Enter chooses,
   Escape closes and returns focus. */
function RoleSelect({ member, disabled, onSelect }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: 0, left: 0, width: 168 });
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  const place = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.max(168, Math.round(rect.width));
    const height = ROLE_OPTIONS.length * 48 + 12;
    const roomBelow = window.innerHeight - rect.bottom;
    const top = roomBelow < height + 12 && rect.top > height + 12
      ? rect.top - height - 6
      : rect.bottom + 6;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    setPos({ top, left, width });
  };

  const openMenu = () => {
    const current = ROLE_OPTIONS.findIndex((option) => option.value === member.role);
    setActive(current < 0 ? 0 : current);
    place();
    setOpen(true);
  };

  const close = (focus = false) => {
    setOpen(false);
    if (focus) triggerRef.current?.focus();
  };

  const choose = (value) => {
    close(true);
    if (value !== member.role) onSelect(value);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      close();
    };
    const onScroll = () => close();
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScroll);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const onTriggerKey = (event) => {
    if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      if (!open) openMenu();
      else close(true);
    }
  };

  const onMenuKey = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + ROLE_OPTIONS.length) % ROLE_OPTIONS.length);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(ROLE_OPTIONS[active].value);
    } else if (event.key === "Tab") {
      close();
    }
  };

  const selected = ROLE_OPTIONS.find((option) => option.value === member.role) || ROLE_OPTIONS[0];

  return (
    <div className="staff-role">
      <button
        ref={triggerRef}
        type="button"
        className={`staff-role-trigger${open ? " is-open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Role for ${member.fullName || member.email}: ${selected.label}`}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onTriggerKey}
      >
        <span className={`staff-role-dot staff-role-dot--${selected.value}`} aria-hidden="true" />
        <span className="staff-role-label">{selected.label}</span>
        <svg className="staff-role-caret" viewBox="0 0 12 8" aria-hidden="true">
          <path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="staff-role-menu"
          role="listbox"
          aria-label={`Choose a role for ${member.fullName || member.email}`}
          tabIndex={-1}
          style={{ top: pos.top, left: pos.left, width: pos.width }}
          onKeyDown={onMenuKey}
          autoFocus
        >
          {ROLE_OPTIONS.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === member.role}
              className={`staff-role-option${option.value === member.role ? " is-selected" : ""}${index === active ? " is-active" : ""}`}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(option.value)}
            >
              <span className={`staff-role-dot staff-role-dot--${option.value}`} aria-hidden="true" />
              <span>
                <strong>{option.label}</strong>
                <small>{option.note}</small>
              </span>
              {option.value === member.role ? (
                <svg className="staff-role-check" viewBox="0 0 14 12" aria-hidden="true">
                  <path d="M1 6.5 5 10.5 13 1.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function Team() {
  const [data, setData] = useState(null);
  const [performance, setPerformance] = useState([]);
  const [invite, setInvite] = useState(emptyInvite);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [showInvite, setShowInvite] = useState(false);
  const [inviteLink, setInviteLink] = useState("");

  const load = useCallback(async () => {
    const [team, perf] = await Promise.all([api("/staff"), api("/staff/performance").catch(() => ({ performance: [] }))]);
    setData(team);
    setPerformance(perf.performance || []);
  }, []);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  async function sendInvite(event) {
    event.preventDefault();
    setBusy("invite");
    setError("");
    setNotice("");
    try {
      const result = await api("/staff/invite", { method: "POST", body: invite });
      setNotice(result.message);
      setInviteLink(result.previewUrl ? `${window.location.origin}${result.previewUrl}` : "");
      setInvite(emptyInvite);
      setShowInvite(false);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function patchMember(id, body) {
    setBusy(id);
    setError("");
    setNotice("");
    try {
      const result = await api(`/staff/${id}`, { method: "PATCH", body });
      setNotice(result.message || "Staff member updated.");
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function resend(id) {
    setBusy(id);
    setError("");
    try {
      const result = await api(`/staff/${id}/resend`, { method: "POST" });
      setNotice(result.message);
      setInviteLink(result.previewUrl ? `${window.location.origin}${result.previewUrl}` : "");
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function remove(member) {
    if (!window.confirm(`Deactivate ${member.fullName || member.email}? They lose access immediately and their open conversations return to the waiting queue.`)) {
      return;
    }
    setBusy(member.id);
    setError("");
    try {
      const result = await api(`/staff/${member.id}`, { method: "DELETE" });
      setNotice(result.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function restore(member) {
    await patchMember(member.id, { status: "active" });
  }

  if (error && !data) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading your support team…</div>;

  const { seats, staff, activity } = data;

  return (
    <div className="dash-stack">
      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}
      {inviteLink ? (
        <div className="form-alert form-alert--info">
          Invitation link (send it to them directly if email delivery is unavailable):{" "}
          <a className="form-alert-link" href={inviteLink}>
            {inviteLink}
          </a>
        </div>
      ) : null}

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Support team</h2>
            <p className="ticket-meta">
              Each representative signs in with their own account and only sees the support inbox for your business.
              They never see your billing, subscription or AI configuration.
            </p>
          </div>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => setShowInvite((open) => !open)}
            disabled={!seats.canInvite && !showInvite}
          >
            {showInvite ? "Close" : "Invite staff"}
          </button>
        </div>

        <div className="support-current">
          <div>
            <span>Plan</span>
            <strong>{seats.planName || seats.planId || "—"}</strong>
          </div>
          <div>
            <span>Staff seats used</span>
            <strong>
              {seats.used} of {seats.limit}
            </strong>
          </div>
          <div>
            <span>Seats available</span>
            <strong>{seats.remaining}</strong>
          </div>
          <div>
            <span>Owner account</span>
            <strong>Not counted as a seat</strong>
          </div>
        </div>

        {!seats.active ? (
          <div className="form-alert form-alert--error">
            Your subscription is not active yet, so support staff seats are unavailable. Complete a plan payment to
            invite your team.
          </div>
        ) : null}
        {seats.limit === 0 ? (
          <div className="form-alert form-alert--error">
            {seats.allowancePending
              ? "Your Enterprise support-staff allowance has not been configured yet. Contact SBD Solutions support so we can set it for your account."
              : "Your current plan does not include support staff accounts. Upgrade your plan to invite representatives."}
          </div>
        ) : null}
        {seats.overLimit ? (
          <div className="form-alert form-alert--error">
            Your plan now allows {seats.limit} staff but you have {seats.used}. Existing staff keep their access and
            records; no new invitations can be sent until the team is within the limit or the plan is upgraded.
          </div>
        ) : null}

        {showInvite ? (
          <form className="stack-form" onSubmit={sendInvite}>
            <div className="form-row">
              <label>
                Email address
                <input
                  type="email"
                  required
                  value={invite.email}
                  onChange={(event) => setInvite({ ...invite, email: event.target.value })}
                  placeholder="teammate@business.com"
                />
              </label>
              <label>
                Full name
                <input
                  value={invite.fullName}
                  onChange={(event) => setInvite({ ...invite, fullName: event.target.value })}
                  placeholder="Their name"
                />
              </label>
            </div>
            <label>
              Role
              <select value={invite.role} onChange={(event) => setInvite({ ...invite, role: event.target.value, permissions: {} })}>
                <option value="agent">Support agent — handles assigned and waiting conversations</option>
                <option value="manager">Support manager — sees the whole queue and can assign work</option>
              </select>
            </label>
            <fieldset className="support-days">
              <legend>Permissions</legend>
              <div className="dash-stack">
                {PERMISSIONS.map((permission) => (
                  <label key={permission.key} className="support-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(invite.permissions[permission.key])}
                      onChange={(event) =>
                        setInvite({
                          ...invite,
                          permissions: { ...invite.permissions, [permission.key]: event.target.checked },
                        })
                      }
                    />
                    <span>
                      <strong>{permission.label}</strong>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <p className="panel-note">
              The invitation is emailed to them and expires after 72 hours. They create their own password — you never
              share yours.
            </p>
            <div className="form-actions">
              <button className="btn btn--primary" disabled={busy === "invite"}>
                {busy === "invite" ? "Sending…" : "Send invitation"}
              </button>
            </div>
          </form>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Staff members</h2>
        </div>
        {staff.length === 0 ? (
          <p className="empty-note">No staff yet. Invite your first support representative above.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Permissions</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {staff.map((member) => (
                  <tr key={member.id}>
                    <td>
                      <strong>{member.fullName || member.email}</strong>
                      <div className="ticket-meta">{member.email}</div>
                      <div className="ticket-meta">
                        {member.status === "invited"
                          ? `Invited ${WHEN(member.invitedAt)} · expires ${WHEN(member.inviteExpiresAt)}`
                          : member.acceptedAt
                            ? `Joined ${WHEN(member.acceptedAt)}`
                            : ""}
                      </div>
                    </td>
                    <td>
                      {/* The role can be corrected before the invitation is
                          accepted as well as after: the server re-checks the
                          owner, the seat and the role's permissions. */}
                      <RoleSelect
                        member={member}
                        disabled={busy === member.id}
                        onSelect={(role) => patchMember(member.id, { role })}
                      />
                    </td>
                    <td>
                      <span className={`admin-pill${member.status === "active" ? "" : " admin-pill--muted"}`}>
                        {STATUS_LABEL[member.status] || member.status}
                      </span>
                    </td>
                    <td>
                      <div className="staff-perm-list">
                        {Object.entries(member.permissions || {})
                          .filter(([, allowed]) => allowed)
                          .map(([key]) => (
                            <span key={key} className="badge">
                              {PERMISSIONS.find((item) => item.key === key)?.label || key}
                            </span>
                          ))}
                      </div>
                    </td>
                    <td>
                      <div className="panel-actions">
                        {member.status === "invited" ? (
                          <button type="button" className="btn btn--ghost btn--sm" disabled={busy === member.id} onClick={() => resend(member.id)}>
                            Resend invite
                          </button>
                        ) : null}
                        {member.status === "inactive" ? (
                          <button type="button" className="btn btn--ghost btn--sm" disabled={busy === member.id} onClick={() => restore(member)}>
                            Reactivate
                          </button>
                        ) : (
                          <button type="button" className="btn btn--ghost btn--sm" disabled={busy === member.id} onClick={() => remove(member)}>
                            Deactivate
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Support performance</h2>
          <p className="ticket-meta">Replies in the last 30 days and conversations each person currently holds.</p>
        </div>
        {performance.length === 0 ? (
          <p className="empty-note">No staff activity yet.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Status</th>
                  <th>Active now</th>
                  <th>Replies (30 days)</th>
                  <th>Resolved total</th>
                  <th>Last support action</th>
                </tr>
              </thead>
              <tbody>
                {performance.map((row) => (
                  <tr key={row.id}>
                    <td>{row.name}</td>
                    <td>{STATUS_LABEL[row.status] || row.status}</td>
                    <td>{row.activeNow}</td>
                    <td>{row.replies30d}</td>
                    <td>{row.resolvedTotal}</td>
                    <td>{WHEN(row.lastActiveAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Recent team activity</h2>
        </div>
        {activity.length === 0 ? (
          <p className="empty-note">No staff actions recorded yet.</p>
        ) : (
          <ul className="ticket-list">
            {activity.map((item) => (
              <li key={item.id}>
                <div className="ticket-row">
                  <strong>{item.action.replace(/\./g, " · ")}</strong>
                  <span className="ticket-meta">
                    {item.staffName || item.staffEmail || "Business owner"} · {WHEN(item.createdAt)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

import { useEffect, useState } from "react";
import { api } from "../../lib/api";

/* Per-admin alert settings.
 *
 * They live on the admin's own account on the server, not in the browser, so a
 * reload or a deploy keeps them. Every type and channel starts on. Turning one
 * off here changes only this admin: another admin and every customer keep
 * their own delivery.
 */
export default function AdminNotificationSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState("");

  useEffect(() => {
    api("/admin/notification-settings")
      .then(setData)
      .catch((err) => setError(err.message));
  }, []);

  async function toggle(type, channel, value) {
    const before = data;
    setSaving(`${type}:${channel}`);
    setError("");
    setNotice("");
    setData((current) => ({
      ...current,
      settings: {
        ...current.settings,
        [type]: { ...current.settings[type], [channel]: value },
      },
    }));
    try {
      const result = await api("/admin/notification-settings", {
        method: "PATCH",
        body: { [type]: { [channel]: value } },
      });
      setData((current) => ({ ...current, settings: result.settings }));
      setNotice(`${result.message} Saved on the server, so it stays after a reload.`);
    } catch (err) {
      setData(before);
      setError(err.message);
    } finally {
      setSaving("");
    }
  }

  if (!data) {
    return error ? (
      <div className="form-alert form-alert--error">{error}</div>
    ) : (
      <div className="dash-loading">Loading alert settings…</div>
    );
  }

  return (
    <section className="panel">
      <div className="panel-head panel-head--row">
        <div>
          <h2>Your alert settings</h2>
          <p>
            Choose how you get each alert. These settings belong to your admin account only. They
            do not change what another admin or a customer receives.
          </p>
        </div>
        <span className="admin-pill">On by default</span>
      </div>

      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? (
        <div className="form-alert form-alert--ok" role="status">
          {notice}
        </div>
      ) : null}

      <div className="pref-grid">
        {data.types.map((type) => (
          <div className="pref-row" key={type.key}>
            <span>
              <strong>{type.label}</strong>
            </span>
            <span className="admin-channel-checks">
              {data.channels.map((channel) => (
                <label className="admin-channel-check" key={channel.key}>
                  <input
                    type="checkbox"
                    checked={Boolean(data.settings[type.key]?.[channel.key])}
                    disabled={saving.startsWith(`${type.key}:`)}
                    onChange={(event) => toggle(type.key, channel.key, event.target.checked)}
                  />
                  <span>{channel.label}</span>
                </label>
              ))}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

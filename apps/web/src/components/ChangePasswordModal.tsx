import { useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import type { AuthUser } from "@musicorbit/shared";
import { changePassword, updateMyProfile } from "../api/client";
import { useModalAccessibility } from "../hooks/useModalAccessibility";

interface ChangePasswordModalProps {
  username: string;
  displayName?: string | null;
  onProfileUpdated?: (user: AuthUser) => void;
  onClose: () => void;
}

export function ChangePasswordModal({
  username,
  displayName = null,
  onProfileUpdated,
  onClose,
}: ChangePasswordModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalAccessibility(dialogRef, onClose);

  const [savedDisplayName, setSavedDisplayName] = useState(displayName ?? "");
  const [displayNameInput, setDisplayNameInput] = useState(displayName ?? "");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaved, setProfileSaved] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const hasProfileChanges = displayNameInput.trim() !== savedDisplayName.trim();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasProfileChanges) return;
    setProfileError(null);
    setProfileSaved(false);
    setSavingProfile(true);
    try {
      const nextVal = displayNameInput.trim() || null;
      const res = await updateMyProfile(nextVal);
      setSavedDisplayName(res.user.displayName ?? "");
      setDisplayNameInput(res.user.displayName ?? "");
      onProfileUpdated?.(res.user);
      setProfileSaved(true);
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "Could not update display name");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (newPassword.length < 8) {
      setError("New password must be at least 8 characters long.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("New passwords do not match.");
      return;
    }

    setSubmitting(true);
    try {
      await changePassword({ currentPassword, newPassword });
      setSuccess(true);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change password");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-password-title"
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl focus:outline-none"
      >
        <div className="mb-5 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/30">
              <KeyRound className="h-5 w-5" />
            </div>
            <div>
              <h2 id="change-password-title" className="text-base font-semibold text-zinc-50">
                Account &amp; Password
              </h2>
              <p className="text-xs text-zinc-400">Username: @{username}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close account settings dialog"
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Display Name section */}
        <form
          onSubmit={(e) => void handleSaveProfile(e)}
          className="mb-5 space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
            <User className="h-3.5 w-3.5 text-amber-400" />
            <span>Display Name</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              data-autofocus
              type="text"
              maxLength={80}
              placeholder={`e.g. Bianca (defaults to ${username})`}
              value={displayNameInput}
              onChange={(e) => {
                setDisplayNameInput(e.target.value);
                setProfileSaved(false);
              }}
              className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-500/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingProfile || !hasProfileChanges}
              title={!hasProfileChanges ? "No changes to save" : undefined}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {savingProfile ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              Save
            </button>
          </div>
          {profileError && <p className="text-[11px] text-red-300">{profileError}</p>}
          {profileSaved && (
            <p className="text-[11px] text-emerald-300">
              Display name saved — greetings, sidebar, and recaps updated.
            </p>
          )}
        </form>

        {success ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-xs text-emerald-200">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <span>
                Password updated and hashed with scrypt. Any other active sessions on other devices
                have been signed out automatically.
              </span>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="flex items-start gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-xs text-zinc-400">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <span>
                Changing your password signs out all other active sessions automatically while
                keeping this browser signed in.
              </span>
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-xs font-medium text-zinc-300">Current Password</span>
              <input
                type={showPasswords ? "text" : "password"}
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-amber-500/60 focus:outline-none"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-zinc-300">New Password</span>
              <input
                type={showPasswords ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={8}
                placeholder="At least 8 characters"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-amber-500/60 focus:outline-none"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-zinc-300">Confirm New Password</span>
              <input
                type={showPasswords ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={8}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-amber-500/60 focus:outline-none"
              />
            </label>

            <button
              type="button"
              onClick={() => setShowPasswords((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs text-zinc-400 transition hover:text-zinc-200"
            >
              {showPasswords ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {showPasswords ? "Hide passwords" : "Show passwords"}
            </button>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 pt-4">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-45"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Update Password
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

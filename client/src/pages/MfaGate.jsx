import React, { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Button } from '../components/UI';

// Super Administrators and Finance Officers must complete authenticator-app two-factor authentication
// before the workspace loads. The server enforces this on every API call; this
// screen only guides the person through setup or the sign-in code.
export default function MfaGate({ user, onVerified, onLogout }) {
  const [mode, setMode] = useState(user?.mfa === 'challenge_required' ? 'challenge' : 'checking');
  const [enrollment, setEnrollment] = useState(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef(null);

  useEffect(() => {
    let live = true;
    api('/auth/me')
      .then((d) => {
        if (!live) return;
        if (!d.user) return onLogout();
        if (d.user.mfa === 'verified' || !d.user.mfa) return onVerified(d.user);
        setMode(d.user.mfa === 'challenge_required' ? 'challenge' : 'intro');
      })
      .catch(() => live && setMode(user?.mfa === 'challenge_required' ? 'challenge' : 'intro'));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode === 'challenge' || mode === 'confirm') input.current?.focus();
  }, [mode]);

  const startSetup = async () => {
    setBusy(true);
    setError('');
    try {
      setEnrollment(await api('/auth/mfa/enroll', { method: 'POST' }));
      setMode('confirm');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    const value = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(value)) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const out = await api('/auth/mfa/verify', {
        method: 'POST',
        body: { code: value, ...(enrollment?.factorId ? { factorId: enrollment.factorId } : {}) },
      });
      onVerified(out.user, out.enrolled);
    } catch (e) {
      setError(e.message);
      setCode('');
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const codeForm = (label) => (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <label className="block">
        <span className="text-sm font-semibold text-navy">{label}</span>
        <input
          ref={input}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9 ]*"
          maxLength={7}
          placeholder="123 456"
          aria-describedby="mfa-error"
          className="mt-2 w-full rounded-xl border border-line-strong bg-white px-4 py-3 text-center text-2xl font-semibold tracking-[0.4em] text-navy outline-none focus:border-cyan focus:ring-2 focus:ring-cyan/20"
        />
      </label>
      <Button type="submit" loading={busy} className="w-full" size="lg">
        Verify and continue
      </Button>
    </form>
  );

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-[#f6f8f6] px-5 py-10">
      <section className="w-full max-w-md rounded-3xl border border-line bg-white p-7 shadow-sm sm:p-9" aria-labelledby="mfa-title">
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-cyan">Administrator security</p>
        <h1 id="mfa-title" className="mt-2 text-2xl font-semibold tracking-tight text-navy">
          {mode === 'challenge' ? 'Enter your verification code' : 'Set up two-factor authentication'}
        </h1>

        {mode === 'checking' && <p className="mt-4 text-sm text-ink-slate">Checking your account security…</p>}

        {mode === 'intro' && (
          <>
            <p className="mt-3 text-sm leading-6 text-ink-slate">
              Super Administrator and Finance Officer accounts need a second step at sign-in. Install an authenticator app such as Google Authenticator,
              Microsoft Authenticator or 1Password on your phone, then continue.
            </p>
            <Button onClick={startSetup} loading={busy} className="mt-6 w-full" size="lg">
              Set up authenticator
            </Button>
          </>
        )}

        {mode === 'confirm' && enrollment && (
          <>
            <p className="mt-3 text-sm leading-6 text-ink-slate">
              Scan this QR code with your authenticator app, then enter the 6-digit code it shows.
            </p>
            <div className="mt-5 flex justify-center rounded-2xl border border-line bg-white p-4">
              <img src={enrollment.qrCode} alt="Authenticator setup QR code" width="200" height="200" className="h-[200px] w-[200px]" />
            </div>
            <details className="mt-3 text-sm text-ink-slate">
              <summary className="cursor-pointer font-semibold text-navy">Can’t scan? Enter the key manually</summary>
              <code className="mt-2 block break-all rounded-lg bg-paper px-3 py-2 font-mono text-xs text-navy">{enrollment.secret}</code>
            </details>
            {codeForm('Code from your authenticator app')}
          </>
        )}

        {mode === 'challenge' && (
          <>
            <p className="mt-3 text-sm leading-6 text-ink-slate">Open your authenticator app and enter the current code for DigiTrans Logistics.</p>
            {codeForm('6-digit code')}
            <p className="mt-4 text-xs leading-5 text-ink-slate">
              Lost your phone? Ask a DigiTrans Super Administrator to reset your two-factor authentication.
            </p>
          </>
        )}

        <p id="mfa-error" role="alert" className="mt-4 min-h-[1.25rem] text-sm font-medium text-rose-600">{error}</p>

        <button type="button" onClick={onLogout} className="mt-2 text-sm font-semibold text-ink-slate underline-offset-4 hover:text-navy hover:underline">
          Sign out
        </button>
      </section>
    </main>
  );
}

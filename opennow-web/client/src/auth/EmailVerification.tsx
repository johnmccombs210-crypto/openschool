import { useRef, type FormEvent, type KeyboardEvent, type ClipboardEvent } from "react";

interface EmailVerificationProps {
  email: string;
  code: string;
  resendSeconds: number;
  demoCode: string | null;
  busy: boolean;
  notice: string;
  onCodeChange(code: string): void;
  onVerify(event: FormEvent<HTMLFormElement>): void;
  onResend(): void;
  onBack(): void;
}

export function EmailVerification(props: EmailVerificationProps) {
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);

  const updateDigit = (index: number, raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (!digits) {
      const next = props.code.split("");
      next[index] = "";
      props.onCodeChange(next.join("").slice(0, 6));
      return;
    }
    if (digits.length > 1) {
      const joined = (props.code.slice(0, index) + digits).slice(0, 6);
      props.onCodeChange(joined);
      inputRefs.current[Math.min(joined.length, 5)]?.focus();
      return;
    }
    const next = props.code.split("");
    next[index] = digits;
    props.onCodeChange(next.join("").slice(0, 6));
    if (index < 5) inputRefs.current[index + 1]?.focus();
  };

  const onKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace" && !props.code[index] && index > 0) inputRefs.current[index - 1]?.focus();
    if (event.key === "ArrowLeft" && index > 0) inputRefs.current[index - 1]?.focus();
    if (event.key === "ArrowRight" && index < 5) inputRefs.current[index + 1]?.focus();
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!pasted) return;
    event.preventDefault();
    props.onCodeChange(pasted);
    inputRefs.current[Math.min(pasted.length, 5)]?.focus();
  };

  return (
    <main className="login-shell verification-shell">
      <div className="login-grain" />
      <header className="brand-lockup">
        <div className="brand-mark"><span /></div>
        <span>OPEN<span className="brand-light">NOW</span></span>
        <span className="brand-edition">EMAIL VERIFICATION</span>
      </header>
      <section className="verification-card">
        <p className="eyebrow"><span className="live-dot" /> ACCOUNT SECURITY / 01</p>
        <h1>Check your<br /><em>inbox.</em></h1>
        <p className="muted">Enter the 6-digit code sent to <strong>{props.email}</strong>.</p>
        {props.demoCode && <div className="demo-code-notice" role="status">LOCAL DEMO PREVIEW · Verification code: <strong>{props.demoCode}</strong></div>}
        <form onSubmit={props.onVerify}>
          <div className="otp-inputs" onPaste={onPaste} aria-label="Six-digit email verification code">
            {Array.from({ length: 6 }, (_, index) => (
              <input
                key={index}
                ref={(element) => { inputRefs.current[index] = element; }}
                aria-label={`Verification digit ${index + 1}`}
                autoComplete={index === 0 ? "one-time-code" : "off"}
                inputMode="numeric"
                maxLength={1}
                pattern="[0-9]*"
                value={props.code[index] ?? ""}
                onChange={(event) => updateDigit(index, event.target.value)}
                onKeyDown={(event) => onKeyDown(index, event)}
              />
            ))}
          </div>
          <button className="button button-lime button-wide" type="submit" disabled={props.busy || props.code.length !== 6}>
            {props.busy ? "VERIFYING…" : "VERIFY CODE"}<span aria-hidden="true">↗</span>
          </button>
        </form>
        <div className="verification-actions">
          <span>{props.resendSeconds > 0 ? `RESEND AVAILABLE IN ${props.resendSeconds}s` : "DIDN'T RECEIVE THE EMAIL?"}</span>
          <button className="text-button" disabled={props.resendSeconds > 0 || props.busy} onClick={props.onResend}>RESEND CODE</button>
        </div>
        {props.notice && <p className="inline-error" role="alert">{props.notice}</p>}
        <button className="text-button" onClick={props.onBack}>BACK TO SIGN IN</button>
      </section>
      <footer className="login-footer"><span>OPENNOW / CLOUD PLAY</span><span>THE CODE EXPIRES AFTER A SHORT TIME</span></footer>
    </main>
  );
}

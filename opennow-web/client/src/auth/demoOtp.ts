const OTP_LENGTH = 6;

export function generateDemoOtp(): string {
  const ceiling = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const word = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(word);
    const candidate = word[0];
    if (candidate === undefined) throw new Error("Secure random number generation is unavailable.");
    value = candidate;
  } while (value >= ceiling);
  return String(value % 1_000_000).padStart(OTP_LENGTH, "0");
}

export function isValidOtp(value: string): boolean {
  return /^\d{6}$/.test(value);
}

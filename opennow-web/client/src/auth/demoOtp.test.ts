import { describe, expect, it } from "vitest";
import { generateDemoOtp, isValidOtp } from "./demoOtp";

describe("demo email verification codes", () => {
  it("generates six digits and accepts only six-digit codes", () => {
    const code = generateDemoOtp();

    expect(code).toMatch(/^\d{6}$/);
    expect(isValidOtp(code)).toBe(true);
    expect(isValidOtp("12345")).toBe(false);
    expect(isValidOtp("12345x")).toBe(false);
  });
});

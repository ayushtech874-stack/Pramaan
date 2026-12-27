import { describe, expect, it } from "vitest";
import {
  ChangePasswordSchema,
  CreateMemberSchema,
  DeleteAccountSchema,
  PASSWORD_MIN_LENGTH,
  SignupSchema,
} from "../src/index.js";

describe("@pramaan/shared auth schemas", () => {
  it("normalises email and accepts valid signup input", () => {
    const parsed = SignupSchema.parse({
      email: "  Owner@Shop.in ",
      password: "strongpassword1",
      shopName: "Shanti Kirana",
      sector: "kirana",
    });

    expect(parsed.email).toBe("owner@shop.in");
    expect(parsed.sector).toBe("kirana");
  });

  it(`rejects passwords shorter than ${PASSWORD_MIN_LENGTH} characters`, () => {
    expect(() =>
      SignupSchema.parse({
        email: "owner@shop.in",
        password: "short",
        shopName: "Shanti Kirana",
        sector: "kirana",
      })
    ).toThrow();

    expect(() =>
      CreateMemberSchema.parse({
        email: "staff@shop.in",
        temporaryPassword: "1234567",
      })
    ).toThrow();

    expect(() =>
      ChangePasswordSchema.parse({
        currentPassword: "oldpassword1",
        newPassword: "1234567",
      })
    ).toThrow();
  });

  it("requires exact DELETE confirmation for account deletion", () => {
    expect(() =>
      DeleteAccountSchema.parse({
        password: "strongpassword1",
        confirm: "delete",
      })
    ).toThrow();

    const ok = DeleteAccountSchema.parse({
      password: "strongpassword1",
      confirm: "DELETE",
    });
    expect(ok.confirm).toBe("DELETE");
  });
});

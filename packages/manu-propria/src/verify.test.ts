import { AppClientError, type VerifyReceiptOptions } from "@clavis.nexus/app";
import { describe, expect, it } from "vitest";
import { callDocument, messageDigestOf, prepareCall, type Call } from "./call.js";
import type { SignedCall } from "./gate.js";
import { APP_ID, appReceipt, fakeVerifier, receiptKey } from "./test-support/fake-clavis.js";
import { verifySignedCall } from "./verify.js";

/** Another app in the same sector as APP_ID */
const OTHER_APP_ID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";

const call: Call = {
  name: "refund",
  arguments: { orderId: "1042", amount: 120 },
  show: "Refund $120.00 on order 1042",
  signer: "pw-alice",
};

async function kept(
  overrides: { show?: string; action?: string; signer?: string; type?: string; request?: string; app?: string } = {},
) {
  const key = await receiptKey();
  const prepared = callDocument(await prepareCall(call), crypto.randomUUID());
  // A line given here stands for one an earlier release accepted, so it does not go through prepareCall
  const document = overrides.show !== undefined ? { ...prepared, show: overrides.show } : prepared;
  const messageDigest = await messageDigestOf(document);
  const requestId = crypto.randomUUID();
  const signedAt = 1_791_747_759;
  const receipt = await appReceipt({
    digest: messageDigest,
    signer: overrides.signer ?? document.signer,
    action: overrides.action ?? document.show,
    request: overrides.request ?? requestId,
    iat: signedAt,
    key,
    ...(overrides.type !== undefined ? { type: overrides.type } : {}),
    ...(overrides.app !== undefined ? { app: overrides.app } : {}),
  });
  const signed: SignedCall = { document, messageDigest, requestId, signer: document.signer, signedAt, receipt };
  return { signed, verifier: fakeVerifier(key) };
}

describe("verifySignedCall", () => {
  it("accepts a kept call whose document, digest, line, signer and countersignature agree", async () => {
    const { signed, verifier } = await kept();
    const stored = JSON.parse(JSON.stringify(signed)) as unknown;
    const result = await verifySignedCall(stored, { verifier, appId: APP_ID });
    expect(result).toEqual({ ok: true, signature: signed, appId: APP_ID });
    // The receipt goes to the verifier as the string that was kept, bound to the request
    expect(verifier.reads).toEqual([{ expect: { aud: `request:${signed.requestId}` }, anchor: "skip" }]);
  });

  it("accepts a kept call whose line an earlier release accepted, and refuses one no release accepted", async () => {
    // Earlier releases accepted the zero-width joiner in this emoji; signatureFor now refuses it, as Clavis does
    const earlier = await kept({ show: "Deploy \u{1f469}\u200d\u{1f4bb} build to eu-west" });
    expect(await verifySignedCall(earlier.signed, { verifier: earlier.verifier, appId: APP_ID })).toEqual({
      ok: true,
      signature: earlier.signed,
      appId: APP_ID,
    });
    const reordered = await kept({ show: "Refund $120.00 on order \u202e2401\u202c" });
    expect(await verifySignedCall(reordered.signed, { verifier: reordered.verifier })).toEqual({ ok: false, reason: "document" });
  });

  it("answers document, without throwing, for a kept document with a lone surrogate", async () => {
    const { signed, verifier } = await kept();
    for (const key of ["name", "show", "signer"] as const) {
      const broken = { ...signed, document: { ...signed.document, [key]: `${signed.document[key]}\ud800` } };
      expect(await verifySignedCall(broken, { verifier }), key).toEqual({ ok: false, reason: "document" });
    }
    expect(verifier.reads).toEqual([]);
  });

  it("refuses a document changed after signing", async () => {
    const { signed, verifier } = await kept();
    const tampered = { ...signed, document: { ...signed.document, arguments: { orderId: "1042", amount: 1200 } } };
    expect(await verifySignedCall(tampered, { verifier })).toEqual({ ok: false, reason: "digest" });
  });

  it("refuses a receipt for another line or another signer", async () => {
    const otherLine = await kept({ action: "Refund $1.00 on order 1042" });
    expect(await verifySignedCall(otherLine.signed, { verifier: otherLine.verifier })).toEqual({ ok: false, reason: "shown" });
    const otherSigner = await kept({ signer: "pw-mallory" });
    expect(await verifySignedCall(otherSigner.signed, { verifier: otherSigner.verifier })).toEqual({
      ok: false,
      reason: "signer",
    });
  });

  it("refuses a record whose time differs from the receipt's", async () => {
    const { signed, verifier } = await kept();
    expect(await verifySignedCall({ ...signed, signedAt: signed.signedAt + 1 }, { verifier })).toEqual({
      ok: false,
      reason: "signed_at",
    });
  });

  it("refuses a receipt for another statement", async () => {
    const { signed, verifier } = await kept({ type: "app.sign.on_behalf@1" });
    expect(await verifySignedCall(signed, { verifier })).toEqual({ ok: false, reason: "digest" });
  });

  it("refuses a receipt Clavis did not countersign, one for another request, or one for another app", async () => {
    const { signed } = await kept();
    const stranger = fakeVerifier(await receiptKey("another-key"));
    expect(await verifySignedCall(signed, { verifier: stranger })).toEqual({
      ok: false,
      reason: "receipt",
      detail: "accepted_kid",
    });
    const moved = await kept({ request: crypto.randomUUID() });
    expect(await verifySignedCall(moved.signed, { verifier: moved.verifier })).toEqual({
      ok: false,
      reason: "receipt",
      detail: "expect_aud",
    });
    const { signed: mine, verifier } = await kept();
    expect(await verifySignedCall(mine, { verifier, appId: "another-app" })).toEqual({
      ok: false,
      reason: "receipt",
      detail: "app",
    });
  });

  it("returns the app the receipt is for, so a receipt another app in the sector requested is told apart", async () => {
    // Apps in one sector get the same signer for a person, so only the receipt's app tells the two apart
    const forB = await kept({ app: OTHER_APP_ID });
    expect(await verifySignedCall(forB.signed, { verifier: forB.verifier })).toEqual({
      ok: true,
      signature: forB.signed,
      appId: OTHER_APP_ID,
    });
    expect(await verifySignedCall(forB.signed, { verifier: forB.verifier, appId: APP_ID })).toEqual({
      ok: false,
      reason: "receipt",
      detail: "app",
    });
  });

  it("refuses a receipt that names no app, even without appId", async () => {
    const { signed, verifier } = await kept();
    const noApp = {
      verifyReceipt: async (receipt: string, options?: VerifyReceiptOptions) => {
        const verified = await verifier.verifyReceipt(receipt, options);
        const { app: _app, ...statement } = verified.statement;
        return { ...verified, statement };
      },
    };
    expect(await verifySignedCall(signed, { verifier: noApp })).toEqual({ ok: false, reason: "receipt", detail: "app" });
  });

  it("refuses a holder receipt", async () => {
    const { signed, verifier } = await kept();
    const holder = {
      verifyReceipt: async (receipt: string, options?: VerifyReceiptOptions) => ({
        ...(await verifier.verifyReceipt(receipt, options)),
        type: "receipt@1" as const,
      }),
    };
    expect(await verifySignedCall(signed, { verifier: holder })).toEqual({ ok: false, reason: "receipt", detail: "type" });
  });

  it("throws when the verifier cannot answer, instead of refusing the record", async () => {
    const { signed } = await kept();
    const unreachable = {
      verifyReceipt: async () => {
        throw new AppClientError("trust_unavailable", "the trust documents cannot be read");
      },
    };
    await expect(verifySignedCall(signed, { verifier: unreachable })).rejects.toMatchObject({ code: "trust_unavailable" });
  });

  it("refuses anything that is not a signed call", async () => {
    const { signed, verifier } = await kept();
    for (const value of [null, "receipt", {}, { messageDigest: "x" }, { ...signed, receipt: JSON.parse(signed.receipt) }, { ...signed, receipt: "" }]) {
      expect(await verifySignedCall(value, { verifier })).toEqual({ ok: false, reason: "shape" });
    }
    expect(verifier.reads).toEqual([]);
  });
});

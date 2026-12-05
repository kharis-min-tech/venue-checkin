/**
 * File content checks. Ported from the reference's src/lib/scan.ts, minus
 * ClamAV — there is no virus scanner to call from a Worker. What remains is
 * what that code did before it handed the file over, and it is the part that
 * catches the realistic problem here: something that isn't the document it
 * claims to be.
 *
 * The declared filename and Content-Type are ignored entirely. Only the bytes
 * decide, so a renamed .exe is refused however it is labelled.
 */

const ALLOWED = [
  { mime: "application/pdf", ext: "pdf", magic: [0x25, 0x50, 0x44, 0x46] },                       // %PDF
  { mime: "image/png", ext: "png", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: "image/jpeg", ext: "jpg", magic: [0xff, 0xd8, 0xff] },
  { mime: "image/gif", ext: "gif", magic: [0x47, 0x49, 0x46, 0x38] },                             // GIF8
  { mime: "image/tiff", ext: "tif", magic: [0x49, 0x49, 0x2a, 0x00] },
  { mime: "image/tiff", ext: "tif", magic: [0x4d, 0x4d, 0x00, 0x2a] }
];

/** Checked after the 4-byte RIFF/ftyp container, which repeats across formats. */
const CONTAINERS = [
  { mime: "image/webp", ext: "webp", at: 0, magic: [0x52, 0x49, 0x46, 0x46], then: { at: 8, magic: [0x57, 0x45, 0x42, 0x50] } },
  { mime: "image/heic", ext: "heic", at: 4, magic: [0x66, 0x74, 0x79, 0x70] } // ftyp — heic/heif/avif
];

export const ALLOWED_DESCRIPTION = "PDF, PNG, JPEG, GIF, TIFF, WebP or HEIC";

function matches(bytes, magic, at = 0) {
  if (bytes.length < at + magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[at + i] !== magic[i]) return false;
  return true;
}

/** What the bytes actually are, or null. */
export function sniff(bytes) {
  for (const type of ALLOWED) {
    if (matches(bytes, type.magic)) return { mime: type.mime, ext: type.ext };
  }
  for (const type of CONTAINERS) {
    if (matches(bytes, type.magic, type.at) && (!type.then || matches(bytes, type.then.magic, type.then.at))) {
      return { mime: type.mime, ext: type.ext };
    }
  }
  return null;
}

const ascii = new TextDecoder("latin1");

/**
 * PDF features that make a document do something when opened. An invoice never
 * needs any of them, so their presence is reported and the file is quarantined
 * rather than offered for download.
 */
const PDF_RISKS = [
  { token: "/JavaScript", detail: "contains JavaScript" },
  { token: "/JS", detail: "contains JavaScript" },
  { token: "/Launch", detail: "tries to launch a program" },
  { token: "/EmbeddedFile", detail: "has another file embedded in it" },
  { token: "/OpenAction", detail: "runs an action when opened" },
  { token: "/AA", detail: "runs an action automatically" },
  { token: "/RichMedia", detail: "embeds media that can run code" }
];

/**
 * Inspect a file.
 *   { ok: true,  mime, ext }                      safe to keep
 *   { ok: false, reason }                          refuse the upload outright
 *   { ok: true,  quarantine: "…" }                 keep the record, don't serve it
 */
export function inspect(bytes, { maxBytes }) {
  if (!bytes.length) return { ok: false, reason: "That file is empty." };
  if (bytes.length > maxBytes) {
    return { ok: false, reason: `That file is larger than ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))}MB.` };
  }

  const type = sniff(bytes);
  if (!type) {
    return {
      ok: false,
      reason: `That doesn't look like a ${ALLOWED_DESCRIPTION} file. Please upload the invoice as a PDF or a photo.`
    };
  }

  if (type.mime === "application/pdf") {
    const text = ascii.decode(bytes);
    if (!text.includes("%%EOF")) {
      return { ok: false, reason: "That PDF looks incomplete or damaged. Please try saving it again." };
    }
    const found = PDF_RISKS.filter((r) => text.includes(r.token));
    if (found.length) {
      return { ok: true, ...type, quarantine: `This PDF ${found[0].detail}, so it has been held for someone to check.` };
    }
  } else {
    // A file that is a valid image AND valid script is a known trick; an
    // invoice photo never contains markup, so treat it as suspicious.
    const head = ascii.decode(bytes.subarray(0, Math.min(bytes.length, 4096))).toLowerCase();
    if (head.includes("<script") || head.includes("<?php")) {
      return { ok: true, ...type, quarantine: "This image also contains code, so it has been held for someone to check." };
    }
    if (type.mime === "image/jpeg" && !(bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9)) {
      return { ok: false, reason: "That photo looks incomplete. Please try uploading it again." };
    }
  }

  return { ok: true, ...type };
}
